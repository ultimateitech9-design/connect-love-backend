import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformApiController } from './platform-api.controller';
import { User } from '../users/user.entity';
import { Contact } from '../support/contact.entity';
import { MatchRelation } from '../matches/match.entity';
import { Payment } from '../platform/payment.entity';
import { SubscriptionPlan } from '../platform/subscription-plan.entity';
import { VerificationRequest } from '../platform/verification-request.entity';
import { PlatformNotification } from '../platform/platform-notification.entity';
import { AuditLog } from '../platform/audit-log.entity';
import { PlatformSetting } from '../platform/platform-setting.entity';
import { PlatformRole } from '../platform/role.entity';
import { RolesGuard } from '../auth/roles.guard';
import { UserActivityService } from '../users/user-activity.service';
import { AdminAccountsService } from '../admin/admin-accounts.service';
import { PaymentsModule } from '../payments/payments.module';
import { MessagesModule } from '../messages/messages.module';
import { AdminDashboardService } from './admin-dashboard.service';
import { AdminReadCache } from './admin-read-cache';
import { AdminReadInvalidation } from './admin-read-invalidation';
import { AdminReadTiming, AdminTimedAuthGuard } from './admin-read-timing';

@Module({
  imports: [
    PaymentsModule,
    MessagesModule,
    TypeOrmModule.forFeature([
      User,
      Contact,
      MatchRelation,
      Payment,
      SubscriptionPlan,
      VerificationRequest,
      PlatformNotification,
      AuditLog,
      PlatformSetting,
      PlatformRole,
    ]),
  ],
  controllers: [PlatformApiController],
  providers: [RolesGuard, UserActivityService, AdminAccountsService, AdminDashboardService, AdminReadCache, AdminReadInvalidation, AdminReadTiming, AdminTimedAuthGuard],
})
export class ApiModule {}
