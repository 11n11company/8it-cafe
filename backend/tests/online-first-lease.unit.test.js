const test = require('node:test');
const assert = require('node:assert/strict');
const { assertCloudWriteAllowedTx } = require('../src/services/hybrid-gateway.service');

function mockClientForConfig(row) {
  return {
    async query(sql) {
      if (sql.includes('FROM outlet_hybrid_configs')) {
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    }
  };
}

test('assertCloudWriteAllowedTx allows CLOUD_PRIMARY when failover lease disabled', async () => {
  const client = mockClientForConfig({
    outlet_id: 'out-1',
    hybrid_mode_enabled: true,
    authority_mode: 'CLOUD_PRIMARY',
    active_gateway_id: 'gw-1',
    active_authority_generation: 3,
    failover_lease_enabled: false,
    cloud_writer_lease_until: null,
    lease_expired: false
  });
  await assert.doesNotReject(() => assertCloudWriteAllowedTx(client, 'comp-1'));
});

test('assertCloudWriteAllowedTx allows CLOUD_PRIMARY when lease is still active', async () => {
  const client = mockClientForConfig({
    outlet_id: 'out-1',
    hybrid_mode_enabled: true,
    authority_mode: 'CLOUD_PRIMARY',
    active_gateway_id: 'gw-1',
    active_authority_generation: 3,
    failover_lease_enabled: true,
    cloud_writer_lease_until: new Date(Date.now() + 60000).toISOString(),
    lease_expired: false
  });
  await assert.doesNotReject(() => assertCloudWriteAllowedTx(client, 'comp-1'));
});

test('assertCloudWriteAllowedTx fences CLOUD_PRIMARY with 409 when failover lease has expired', async () => {
  const client = mockClientForConfig({
    outlet_id: 'out-1',
    hybrid_mode_enabled: true,
    authority_mode: 'CLOUD_PRIMARY',
    active_gateway_id: 'gw-1',
    active_authority_generation: 3,
    failover_lease_enabled: true,
    cloud_writer_lease_until: new Date(Date.now() - 10000).toISOString(),
    lease_expired: true
  });
  await assert.rejects(
    () => assertCloudWriteAllowedTx(client, 'comp-1'),
    (err) => err.statusCode === 409 && err.code === 'CLOUD_LEASE_EXPIRED_FAILOVER_ACTIVE'
  );
});

test('assertCloudWriteAllowedTx rejects LOCAL_FAILOVER with 409 HYBRID_LOCAL_AUTHORITY_ACTIVE', async () => {
  const client = mockClientForConfig({
    outlet_id: 'out-1',
    hybrid_mode_enabled: true,
    authority_mode: 'LOCAL_FAILOVER',
    active_gateway_id: 'gw-1',
    active_authority_generation: 4,
    failover_lease_enabled: true,
    cloud_writer_lease_until: null,
    lease_expired: false
  });
  await assert.rejects(
    () => assertCloudWriteAllowedTx(client, 'comp-1'),
    (err) => err.statusCode === 409 && err.code === 'HYBRID_LOCAL_AUTHORITY_ACTIVE'
  );
});
