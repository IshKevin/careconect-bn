import type { RequestHandler } from 'express';
import multer from 'multer';
import { config } from '../config/env';
import { FileUploadError } from '../utils/errors';

// PF18: one file per request, held in memory (the limit is FILE_MAX_MB, 10 MB by default), in the
// form field "file". Its real type is checked later from its bytes, not from what the client says.
const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.storage.maxBytes, files: 1, fields: 20, fieldSize: 4096, parts: 25 },
}).single('file');

export const singleUpload: RequestHandler = (req, res, next) => {
  parser(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      const message =
        error.code === 'LIMIT_FILE_SIZE'
          ? `The file is too large. The limit is ${Math.round(config.storage.maxBytes / 1024 / 1024)} MB`
          : error.code === 'LIMIT_UNEXPECTED_FILE'
            ? 'Send one file, in the field "file"'
            : 'The upload could not be read';
      return next(new FileUploadError(message));
    }
    next(error);
  });
};
