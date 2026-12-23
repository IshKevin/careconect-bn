import { requestContext } from './utils/request-context';
import express from 'express';
import { maintenanceGuard } from './middleware/maintenance';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import compression from 'compression';
import { config } from './config/env';
import { errorHandler } from './middleware/errorHandler';
import { notFoundHandler } from './middleware/notFoundHandler';
import { requestId } from './middleware/requestId';
import 'express-async-errors';
import { apiRouter } from './routes';
import { healthCheck } from './config/database';
import { httpMetrics, metricsEndpoint } from './services/metrics.service';
import { apiRateLimit } from './middleware/rateLimit';

// Create Express application
const app = express();

// Trust proxy for accurate IP addresses (Neon or other cloud proxies)
app.set('trust proxy', 1);



// Apply CORS middleware
// Content-Disposition is exposed so browsers can read the file name of downloads (FHIR record export).
app.use(cors({ origin: config.corsOrigin.split(',').map((origin) => origin.trim()), exposedHeaders: ['Content-Disposition'] }));

// Request ID middleware (must be early in the chain)
app.use(requestId);

// Section 15: request metrics (IN07) and an API-wide rate limit (IN14).
app.use(httpMetrics);
app.get('/metrics', metricsEndpoint);
app.use(apiRateLimit);

// HTTP request logging
// Query strings are left out: they can hold search text or an email address (IN15).
morgan.token('path', (req) => (req as express.Request).originalUrl.split('?')[0]);
if (config.env !== 'test') {
  app.use(morgan(config.env === 'production'
    ? ':remote-addr - :remote-user [:date[clf]] ":method :path HTTP/:http-version" :status :res[content-length] ":user-agent" :response-time ms'
    : ':method :path :status :response-time ms - :res[content-length]'));
}

// Compression middleware
app.use(compression());

// Security middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
    },
  },
  hsts: {
    maxAge: 31536000, // 1 year
    includeSubDomains: true,
    preload: true,
  },
}));

// Body parsing middleware
// Keep the raw body for webhook signature checks (Resend/Svix signs the exact bytes).
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => {
    (req as typeof req & { rawBody?: Buffer }).rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Health check endpoint
app.get('/health', async (_req, res) => {
  const dbHealth = await healthCheck();
  const isHealthy = dbHealth.status === 'healthy';
  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 'healthy' : 'unhealthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    version: config.apiVersion,
    environment: config.env,
    services: {
      database: dbHealth,
    },
    memory: {
      used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
      percentage: Math.round((process.memoryUsage().heapUsed / process.memoryUsage().heapTotal) * 100),
    },
  });
});

// Root endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'IsanoMed Healthcare Management System API',
    version: config.apiVersion,
    environment: config.env,
    health: `${req.protocol}://${req.get('host')}/health`,
    timestamp: new Date().toISOString(),
  });
});

// Maintenance mode (admin setting): refuse changes from non-admins while it is on.
app.use(requestContext);
app.use(maintenanceGuard);
app.use(apiRouter);

// 404 handler for undefined routes
app.use(notFoundHandler);

// Global error handler (must be last)
app.use(errorHandler);

export { app };