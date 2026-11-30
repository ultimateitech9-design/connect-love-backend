import { ForbiddenException, Injectable } from '@nestjs/common';
import { DataSource, ObjectLiteral, EntityTarget } from 'typeorm';
import { User } from '../users/user.entity';
import { Agent } from '../agents/agent.entity';
import { MatchRelation, MatchStatus } from '../matches/match.entity';
import { Contact } from '../support/contact.entity';
import { Payment } from '../platform/payment.entity';
import { AuditLog } from '../platform/audit-log.entity';
import { PlatformRole } from '../platform/role.entity';
import { AdminReadCache } from './admin-read-cache';
import { AdminLogsQueryDto } from './admin-logs-query.dto';

type Rollup = Record<string, string | number | null>;
const number = (value: unknown) => Number(value) || 0;
function delta(current: number, previous: number) { return previous === 0 ? (current === 0 ? '0%' : '+100%') : `${current >= previous ? '+' : ''}${((current - previous) / previous * 100).toFixed(1)}%`; }

@Injectable()
export class AdminDashboardService {
  constructor(private readonly db: DataSource, private readonly cache: AdminReadCache) {}

  private rollup<T extends ObjectLiteral>(entity: EntityTarget<T>, now: Date) {
    return this.db.getRepository(entity).createQueryBuilder('r').maxExecutionTime(2000)
      .select("DATE_FORMAT(r.createdAt, '%Y-%m')", 'month')
      .addSelect('COUNT(*)', 'total')
      .addSelect('SUM(r.createdAt >= :currentStart AND r.createdAt < :now)', 'current')
      .addSelect('SUM(r.createdAt >= :previousStart AND r.createdAt < :currentStart)', 'previous')
      .setParameters({ now, currentStart: new Date(now.getTime() - 30 * 86400000), previousStart: new Date(now.getTime() - 60 * 86400000) })
      .groupBy("DATE_FORMAT(r.createdAt, '%Y-%m')");
  }

  async dashboard(role: string, userId: string) {
    if (!['super_admin', 'admin'].includes(role)) throw new ForbiddenException();
    const [data, access] = await Promise.all([
      this.cache.get(`dashboard:${role}`, 15000, () => this.metrics(role === 'super_admin')),
      this.cache.get(`access:${role}:${userId}`, 5000, async () => {
        const [sessions, permissions] = await Promise.all([
          this.db.getRepository(AuditLog).createQueryBuilder('l').where('l.userId = :userId', { userId }).andWhere('l.loginAt IS NOT NULL AND l.logoutAt IS NULL').getCount(),
          this.db.getRepository(PlatformRole).findOne({ where: { role: role === 'super_admin' ? 'Super Admin' : 'Admin' }, select: ['permissions'] }),
        ]);
        return { activeSessions: sessions, permissions: permissions?.permissions ?? null };
      }),
    ]);
    return { ...data, access };
  }

  private async metrics(includeAgents: boolean) {
    const now = new Date();
    const paid = "(r.plan IN ('gold','platinum') AND (r.planExpiresAt IS NULL OR r.planExpiresAt > :now))";
    const [users, agents, matches, payments, reports] = await Promise.all([
      this.rollup(User, now).addSelect("SUM(r.status = 'active')", 'active').addSelect(`SUM(${paid})`, 'premium')
        .addSelect('SUM(r.createdByAgentId IS NOT NULL)', 'agentCreated')
        .addSelect(`SUM(${paid} AND r.createdAt >= :currentStart AND r.createdAt < :now)`, 'premiumCurrent')
        .addSelect(`SUM(${paid} AND r.createdAt >= :previousStart AND r.createdAt < :currentStart)`, 'premiumPrevious').getRawMany<Rollup>(),
      includeAgents ? this.rollup(Agent, now).andWhere("r.status <> 'deleted'").addSelect("SUM(r.status = 'active')", 'active').getRawMany<Rollup>() : Promise.resolve([] as Rollup[]),
      this.rollup(MatchRelation, now).where('r.status = :matched', { matched: MatchStatus.MATCHED }).getRawMany<Rollup>(),
      this.rollup(Payment, now).where("r.status = 'successful'").addSelect('SUM(r.amount)', 'amount')
        .addSelect('SUM(CASE WHEN r.createdAt >= :currentStart AND r.createdAt < :now THEN r.amount ELSE 0 END)', 'amountCurrent')
        .addSelect('SUM(CASE WHEN r.createdAt >= :previousStart AND r.createdAt < :currentStart THEN r.amount ELSE 0 END)', 'amountPrevious').getRawMany<Rollup>(),
      this.rollup(Contact, now).addSelect("SUM(r.status = 'open')", 'open').getRawMany<Rollup>(),
    ]);
    const sum = (rows: Rollup[], key: string) => rows.reduce((total, row) => total + number(row[key]), 0);
    const periods = (rows: Rollup[]) => delta(sum(rows, 'current'), sum(rows, 'previous'));
    const monthly = new Map<string, { month: string; m: string; users: number; matches: number }>();
    for (const [rows, field] of [[users, 'users'], [agents, 'users'], [matches, 'matches']] as const) {
      for (const row of rows) {
        const month = String(row.month);
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        if (!monthly.has(month)) monthly.set(month, { month, m: new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' }), users: 0, matches: 0 });
        monthly.get(month)![field] += number(row.total);
      }
    }
    const growth = [...monthly.values()].sort((a, b) => a.month.localeCompare(b.month));
    return {
      stats: [
        ...(includeAgents ? [{ label: 'Agent-created Users', value: String(sum(users, 'agentCreated')), delta: 'Live DB' }, { label: 'Registered Agents', value: String(sum(agents, 'total')), delta: 'Live DB' }] : []),
        { label: 'Total Users', value: String(sum(users, 'total') + sum(agents, 'total')), delta: periods([...users, ...agents]) },
        { label: 'Active Users', value: String(sum(users, 'active') + sum(agents, 'active')), delta: 'Live DB' },
        { label: 'Matches Done', value: String(sum(matches, 'total')), delta: periods(matches) },
        { label: 'Total Revenue', value: `₹${sum(payments, 'amount').toLocaleString('en-IN')}`, delta: delta(sum(payments, 'amountCurrent'), sum(payments, 'amountPrevious')) },
        { label: 'Pending Reports', value: String(sum(reports, 'open')), delta: periods(reports) },
        { label: 'Premium Users', value: String(sum(users, 'premium')), delta: delta(sum(users, 'premiumCurrent'), sum(users, 'premiumPrevious')) },
      ], growth,
    };
  }

  async logs(role: string, query: AdminLogsQueryDto) {
    if (role !== 'super_admin') throw new ForbiddenException();
    const recent = query.view === 'recent';
    const page = recent ? 1 : (query.page || 1), limit = recent ? Math.min(query.limit || 10, 10) : Math.min(query.limit || 15, 100);
    const search = query.search?.trim() || '', status = query.status || 'All';
    return this.cache.get(`logs:${JSON.stringify([recent, page, limit, search, status])}`, 5000, async () => {
      const qb = this.db.getRepository(AuditLog).createQueryBuilder('l').maxExecutionTime(2000);
      if (search) qb.andWhere("(LOCATE(:search,l.user)>0 OR LOCATE(:search,REPLACE(l.role,'_',' '))>0 OR LOCATE(:search,l.ipAddress)>0 OR LOCATE(:search,l.activity)>0)", { search });
      if (status === 'Active') qb.andWhere('l.loginAt IS NOT NULL AND l.logoutAt IS NULL');
      if (status === 'Completed') qb.andWhere('l.loginAt IS NOT NULL AND l.logoutAt IS NOT NULL');
      const rows = qb.clone().select(recent ? ['l.id', 'l.activity', 'l.module', 'l.createdAt'] : ['l.id', 'l.user', 'l.activity', 'l.ipAddress', 'l.action', 'l.module', 'l.role', 'l.device', 'l.loginAt', 'l.lastActivityAt', 'l.logoutAt', 'l.durationSeconds', 'l.createdAt'])
        .orderBy('l.createdAt', 'DESC').addOrderBy('l.id', 'DESC').skip((page - 1) * limit).take(limit).getMany();
      if (recent) return { logs: await rows, page, limit, hasMore: false };
      const [logs, total, summary] = await Promise.all([rows, qb.clone().getCount(), this.cache.get('logs:session-summary', 5000, () => this.db.getRepository(AuditLog).createQueryBuilder('l').maxExecutionTime(2000)
        .select('COUNT(l.loginAt)', 'totalSessions').addSelect('SUM(l.loginAt IS NOT NULL AND l.logoutAt IS NULL)', 'activeSessions')
        .addSelect('SUM(l.loginAt IS NOT NULL AND l.logoutAt IS NOT NULL)', 'completedSessions')
        .addSelect('SUM(CASE WHEN l.loginAt IS NOT NULL THEN COALESCE(l.durationSeconds,GREATEST(0,TIMESTAMPDIFF(SECOND,l.loginAt,:now))) ELSE 0 END)', 'totalUsageSeconds').setParameter('now', new Date()).getRawOne())]);
      return { logs: logs.map(log => ({ ...log, durationSeconds: log.loginAt ? log.durationSeconds ?? Math.max(0, Math.floor((Date.now() - log.loginAt.getTime()) / 1000)) : null })), total, page, limit, hasMore: page * limit < total,
        summary: Object.fromEntries(Object.entries(summary || {}).map(([key, value]) => [key, number(value)])) };
    });
  }
}
