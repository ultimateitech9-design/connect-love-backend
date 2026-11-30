import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { User } from '../users/user.entity';
import { Contact } from '../support/contact.entity';
import { Payment } from '../platform/payment.entity';
import { VerificationRequest } from '../platform/verification-request.entity';
import { RolesGuard } from '../auth/roles.guard';
import { Agent } from '../agents/agent.entity';

@Module({
  imports: [TypeOrmModule.forFeature([User, Contact, Payment, VerificationRequest, Agent])],
  controllers: [AdminController],
  providers: [AdminService, RolesGuard],
})
export class AdminModule {}
