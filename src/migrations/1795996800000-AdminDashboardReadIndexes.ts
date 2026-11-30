import { MigrationInterface, QueryRunner, TableIndex } from 'typeorm';

const indexes: [string, string, string[]][] = [
  ['users', 'IDX_dashboard_user_rollup', ['createdAt', 'status', 'plan', 'planExpiresAt', 'createdByAgentId']],
  ['agents', 'IDX_dashboard_agent_rollup', ['createdAt', 'status']],
  ['matches', 'IDX_dashboard_match_rollup', ['status', 'createdAt']],
  ['payments', 'IDX_dashboard_payment_rollup', ['status', 'createdAt', 'amount']],
  ['contacts', 'IDX_dashboard_contact_rollup', ['createdAt', 'status']],
  ['audit_logs', 'IDX_audit_recent', ['createdAt', 'id']],
  ['audit_logs', 'IDX_audit_owner_sessions', ['userId', 'logoutAt', 'loginAt']],
  ['audit_logs', 'IDX_audit_session_summary', ['loginAt', 'logoutAt', 'durationSeconds']],
];

export class AdminDashboardReadIndexes1795996800000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    for (const [table, name, columnNames] of indexes) {
      const schema = await runner.getTable(table);
      if (schema && !schema.indices.some(index => index.name === name)) await runner.createIndex(table, new TableIndex({ name, columnNames }));
    }
  }
  async down(runner: QueryRunner) {
    for (const [table, name] of [...indexes].reverse()) {
      const schema = await runner.getTable(table);
      if (schema?.indices.some(index => index.name === name)) await runner.dropIndex(table, name);
    }
  }
}
