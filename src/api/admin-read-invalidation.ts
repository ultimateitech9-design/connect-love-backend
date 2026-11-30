import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource, EntitySubscriberInterface, InsertEvent, RemoveEvent, UpdateEvent, QueryRunner, TransactionCommitEvent, TransactionRollbackEvent } from 'typeorm';
import { AdminReadCache } from './admin-read-cache';

const METRIC_ENTITIES = new Set(['User', 'Agent', 'MatchRelation', 'Payment', 'Contact']);
const USER_METRICS = new Set(['status', 'role', 'plan', 'planExpiresAt', 'createdByAgentId', 'createdAt']);

@Injectable()
export class AdminReadInvalidation implements EntitySubscriberInterface, OnModuleInit, OnModuleDestroy {
  constructor(private readonly db: DataSource, private readonly cache: AdminReadCache) {}
  onModuleInit() { this.db.subscribers.push(this); }
  onModuleDestroy() { const index = this.db.subscribers.indexOf(this); if (index >= 0) this.db.subscribers.splice(index, 1); }
  private changed(runner: QueryRunner, prefixes: string[]) {
    if (!runner.isTransactionActive) { prefixes.forEach(prefix => this.cache.invalidate(prefix)); return; }
    const dirty = runner.data.adminReadDirty ||= new Set<string>();
    prefixes.forEach(prefix => dirty.add(prefix));
  }
  private event(event: InsertEvent<unknown> | UpdateEvent<unknown> | RemoveEvent<unknown>, update = false) {
    const name = event.metadata.name;
    if (name === 'AuditLog') { this.changed(event.queryRunner, ['logs:', 'access:']); return; }
    if (name === 'PlatformRole') { this.changed(event.queryRunner, ['access:']); return; }
    if (!METRIC_ENTITIES.has(name)) return;
    if (update && name === 'User') {
      const updated = (event as UpdateEvent<unknown>).updatedColumns;
      const keys = updated?.length ? updated.map(column => column.propertyName) : Object.keys(event.entity || {});
      // Presence, photo, bio and location updates do not alter dashboard totals.
      if (keys.length && !keys.some(key => USER_METRICS.has(key))) return;
    }
    this.changed(event.queryRunner, ['dashboard:']);
  }
  afterInsert(event: InsertEvent<unknown>) { this.event(event); }
  afterUpdate(event: UpdateEvent<unknown>) { this.event(event, true); }
  afterRemove(event: RemoveEvent<unknown>) { this.event(event); }
  afterTransactionCommit(event: TransactionCommitEvent) {
    const dirty: Set<string> | undefined = event.queryRunner.data.adminReadDirty;
    if (dirty && !event.queryRunner.isTransactionActive) { delete event.queryRunner.data.adminReadDirty; dirty.forEach(prefix => this.cache.invalidate(prefix)); }
  }
  afterTransactionRollback(event: TransactionRollbackEvent) { if (!event.queryRunner.isTransactionActive) delete event.queryRunner.data.adminReadDirty; }
}
