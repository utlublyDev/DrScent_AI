import { Global, Module } from '@nestjs/common';
import { AppLogger } from './app-logger.service';

/** Global so main.ts can app.get(AppLogger) and every module can log. */
@Global()
@Module({ providers: [AppLogger], exports: [AppLogger] })
export class LoggerModule {}
