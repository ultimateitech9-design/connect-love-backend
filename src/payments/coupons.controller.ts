import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { Coupon, type CouponPlan } from './coupon.entity';

type CouponInput = { code?: string; discountPercent?: number; applicablePlan?: CouponPlan; expiresAt?: string | null; maxUses?: number | null; active?: boolean };

@Controller('api/coupons')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('super_admin')
export class CouponsController {
  constructor(@InjectRepository(Coupon) private readonly coupons: Repository<Coupon>) {}

  @Get()
  list() { return this.coupons.find({ order: { createdAt: 'DESC' } }); }

  private values(body: CouponInput, partial = false) {
    const result: Partial<Coupon> = {};
    if (!partial || body.code !== undefined) {
      const code = String(body.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9@_-]{3,32}$/.test(code)) throw new BadRequestException('Coupon code must be 3-32 letters, numbers, @, _ or -.');
      result.code = code;
    }
    if (!partial || body.discountPercent !== undefined) {
      const discount = Number(body.discountPercent);
      if (!Number.isInteger(discount) || discount < 1 || discount > 99) throw new BadRequestException('Discount must be between 1% and 99%.');
      result.discountPercent = discount;
    }
    if (body.applicablePlan !== undefined || !partial) {
      const plan = body.applicablePlan || 'all';
      if (!['all', 'gold', 'platinum', 'coins'].includes(plan)) throw new BadRequestException('Invalid applicable plan.');
      result.applicablePlan = plan;
    }
    if (body.expiresAt !== undefined) {
      const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
      if (expiresAt && Number.isNaN(expiresAt.getTime())) throw new BadRequestException('Invalid expiry date.');
      if (expiresAt && expiresAt.getTime() <= Date.now()) throw new BadRequestException('Expiry date must be in the future.');
      result.expiresAt = expiresAt;
    }
    if (body.maxUses !== undefined) {
      const maxUses = body.maxUses === null ? null : Number(body.maxUses);
      if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) throw new BadRequestException('Usage limit must be at least 1.');
      result.maxUses = maxUses;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') throw new BadRequestException('Active must be true or false.');
      result.active = body.active;
    }
    return result;
  }

  @Post()
  async create(@Body() body: CouponInput) {
    try { return await this.coupons.save(this.coupons.create(this.values(body))); }
    catch (error: any) { if (error?.code === 'ER_DUP_ENTRY') throw new BadRequestException('This coupon code already exists.'); throw error; }
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() body: CouponInput) {
    const values = this.values(body, true);
    try {
      return await this.coupons.manager.transaction(async manager => {
        const repo = manager.getRepository(Coupon);
        const coupon = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!coupon) throw new NotFoundException('Coupon not found.');
        // Serialize status changes with coupon redemption; never overwrite usage
        // using an entity read before a concurrent payment completed.
        Object.assign(coupon, values);
        return repo.save(coupon);
      });
    }
    catch (error: any) { if (error?.code === 'ER_DUP_ENTRY') throw new BadRequestException('This coupon code already exists.'); throw error; }
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    return this.coupons.manager.transaction(async manager => {
      const repo = manager.getRepository(Coupon);
      const coupon = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (coupon) await repo.remove(coupon);
      // Payments and wallet transactions retain their couponCode/discount
      // snapshots independently. Deleting a used coupon keeps that history.
      return { deleted: true };
    });
  }
}
