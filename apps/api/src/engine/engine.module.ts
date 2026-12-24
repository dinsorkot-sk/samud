import { PacksService } from './packs.service';
import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { EngineController } from './engine.controller';
import { AttachmentsController } from './attachments.controller';
import { DataTransferController } from './data-transfer.controller';
import { EngineErrorFilter } from './errors.filter';
import { EngineService } from './engine.service';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { AuthInviteWorker } from './auth-invite-worker';
import { PortalController } from './portal.controller';
import { BusController } from './bus.controller';
import { PlatformController } from './platform.controller';
import { LicenseService } from './license.service';
import { ReportPdfService } from './report-pdf.service';
import { SmtpMailService } from './smtp-mail.service';
import { SchedulerWorker } from './scheduler.worker';
import { EtaxController } from './etax/etax.controller';
import { AutomationController, TodosController } from './automation/automation.controller';
import { FieldController } from './field/field.controller';
import { PaymentsController } from './payments/payments.controller';

@Module({
  controllers: [AuthController, EngineController, AttachmentsController, DataTransferController, PortalController, BusController, PlatformController, EtaxController, PaymentsController, FieldController, AutomationController, TodosController],
  providers: [EngineService, AuthService, AuthInviteWorker, ReportPdfService, SmtpMailService, PacksService, SchedulerWorker, LicenseService, { provide: APP_FILTER, useClass: EngineErrorFilter }],
  exports: [EngineService],
})
export class EngineModule {}
