import { Module } from '@nestjs/common';
import { StatusController } from './status.controller';
import { SyncService } from './sync.service';
import { WbClient } from './wb.client';

@Module({
  controllers: [StatusController],
  providers: [SyncService, WbClient],
})
export class AppModule {}
