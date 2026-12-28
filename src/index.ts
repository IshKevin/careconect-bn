import { assertEventContractsLoad } from './services/events.service';
import { createServer } from 'http';
import { app } from './app';
import { config } from './config/env';
import { testConnection, closeConnection } from './config/database';
import { logger } from './config/logger';
import { attachVideoSignaling } from './realtime/video-signaling';
import { runReconciliation } from './services/reconciliation.service';
import { startMonitorWorker } from './services/monitoring.service';
import { startSecurityMonitor } from './services/security-monitoring.service';
import { startOversightAlertWorker } from './services/oversight/oversight.service';
import { defineRecurring, startJobs, stopJobs } from './services/jobs.service';
import './services/file.service'; // defines the file scan job
import { startReminderWorker } from './services/appointment-notify.service';
import { startNotificationWorker } from './services/notify.service';
import { startEscalationWorker } from './services/emergency.service';

// Server startup function
const startServer = async (): Promise<void> => {
  try {
    // Test database connection
    logger.info('Testing database connection...');
    const isConnected = await testConnection();
    
    if (!isConnected) {
      throw new Error('Database connection failed');
    }

    // Start the server
    const server = createServer(app);
    attachVideoSignaling(server, config.corsOrigins);

    server.listen(config.port, () => {
      logger.info('Server started successfully', {
        port: config.port,
        environment: config.env,
        version: config.apiVersion,
        nodeVersion: process.version,
        platform: process.platform,
        architecture: process.arch,
        pid: process.pid,
        uptime: process.uptime(),
        memoryUsage: process.memoryUsage(),
      });

      // Log server URLs
      const baseUrl = `http://localhost:${config.port}`;
      logger.info('Server endpoints available:', {
        health: `${baseUrl}/health`,
        api: `${baseUrl}/api/${config.apiVersion}`,
      });
    });

    // PAY-07: scheduled reconciliation (off when RECONCILIATION_INTERVAL_HOURS=0). PF21: a background job.
    defineRecurring('payment-reconciliation', config.reconciliation.intervalHours * 60 * 60 * 1000, () => runReconciliation('schedule'));

    // PC04: appointment reminders (off when REMINDER_INTERVAL_MINUTES=0).
    // Section 16.2: a contract that does not load stops the server here, not a request later.
    logger.info(`Event contracts loaded: ${assertEventContractsLoad()} types`);
    startReminderWorker(config.reminders.intervalMinutes);
    // Section 14: with NOTIFICATIONS_DELIVERY=external, isanomed-notifications sends queued messages.
    if (config.notifications.delivery === 'inline') startNotificationWorker(config.notifications.intervalSeconds);
    else logger.info('Notification worker not started here: NOTIFICATIONS_DELIVERY=external (isanomed-notifications sends queued messages)');
    startEscalationWorker(config.emergency.escalationIntervalSeconds);
    startMonitorWorker(config.monitoring.intervalSeconds);
    startSecurityMonitor(config.securityMonitor.intervalSeconds);
    // Owner oversight: sensitive actions become alerts for platform admins (portal, SMS/email).
    startOversightAlertWorker(config.oversight.alertIntervalSeconds);
    // PF21: start the job worker and schedules once every job is defined.
    startJobs().catch((error) => {
      logger.error('Background jobs did not start', { error: error instanceof Error ? error.message : String(error) });
      process.exit(1);
    });

    // Graceful shutdown handlers
    const gracefulShutdown = async (signal: string): Promise<void> => {
      logger.info(`${signal} received, starting graceful shutdown...`);

      // Stop accepting new connections
      server.close(async (error) => {
        if (error) {
          logger.error('Error during server shutdown:', error);
          process.exit(1);
        }

        try {
          await stopJobs();
          // Close database connections
          logger.info('Closing database connections...');
          await closeConnection();
          logger.info('Graceful shutdown completed');
          process.exit(0);
        } catch (shutdownError) {
          logger.error('Error during graceful shutdown:', shutdownError);
          process.exit(1);
        }
      });

      // Force shutdown after 30 seconds
      setTimeout(() => {
        logger.error('Forced shutdown after timeout');
        process.exit(1);
      }, 30000);
    };

    // Handle shutdown signals
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

    // Handle uncaught exceptions
    process.on('uncaughtException', (error) => {
      logger.error('Uncaught Exception:', error);
      process.exit(1);
    });

    // Handle unhandled promise rejections
    process.on('unhandledRejection', (reason, promise) => {
      logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
      process.exit(1);
    });

    // Handle server errors
    server.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        logger.error(`Port ${config.port} is already in use`);
      } else if (error.code === 'EACCES') {
        logger.error(`Permission denied to bind to port ${config.port}`);
      } else {
        logger.error('Server error:', error);
      }
      process.exit(1);
    });

  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
};

// Start the server
startServer().catch((error) => {
  logger.error('Unhandled error during server startup:', error);
  process.exit(1);
});