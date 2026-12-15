/**
 * Concurrent KOT Enqueue & Per-Printer Claim Serialization Tests
 * Verifies that simultaneous Waiter + Cashier KOT print clicks:
 * 1. Serialize per-printer enqueue with clock_timestamp() microsecond ordering.
 * 2. Serialize claimNextPrintJobs per physical printer so two agents never collide on TCP 9100.
 * 3. Queue and print both KOTs cleanly in strict FIFO order.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { pool } = require('../src/config/database');
const { dispatchKotToKitchenPrinters } = require('../src/services/kot.service');
const { claimNextPrintJobs } = require('../src/services/printer.service');

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const KITCHEN_PRINTER_ID = 'aaaa2222-2222-4222-8222-222222222222';
const WAITER_AGENT_ID = 'bbbb3333-3333-4333-8333-333333333333';
const CASHIER_AGENT_ID = 'cccc4444-4444-4444-8444-444444444444';

describe('Simultaneous Waiter & Cashier KOT Print Queue Serialization', () => {
  it('enqueues simultaneous Waiter + Cashier KOTs with per-printer lock and clock_timestamp()', async () => {
    const locks = [];
    const insertedJobs = [];
    let tick = 1000;

    const mockClient = {
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.includes('pg_advisory_xact_lock')) {
          locks.push(params[0]);
          return { rows: [] };
        }
        if (s.includes('FROM printers')) {
          return {
            rows: [{
              id: KITCHEN_PRINTER_ID,
              printer_code: 'KIT1',
              printer_name: 'Kitchen Printer',
              printer_role: 'KITCHEN_KOT',
              ip_address: '192.168.1.100',
              port: 9100,
              paper_width_mm: 80,
              characters_per_line: 48,
              is_default: true
            }]
          };
        }
        if (s.includes('FROM category_printer_mappings')) {
          return { rows: [] };
        }
        if (s.includes('INSERT INTO print_jobs')) {
          assert.match(s, /clock_timestamp\(\)/);
          insertedJobs.push({ id: params[0], kotId: params[2], printerId: params[3], seqTs: ++tick });
          return { rows: [] };
        }
        return { rows: [] };
      }
    };

    const [waiterRes, cashierRes] = await Promise.all([
      dispatchKotToKitchenPrinters(mockClient, {
        companyId: COMPANY_ID,
        kotId: 'kot-waiter-1',
        kotNumber: 'KOT-T1-B1-0001',
        orderType: 'DINE_IN',
        tableNumber: 'Table 1',
        waiterName: 'Naseem',
        items: [{ brandName: '8it Cafe', itemName: 'Caffe Latte', quantity: 1 }]
      }),
      dispatchKotToKitchenPrinters(mockClient, {
        companyId: COMPANY_ID,
        kotId: 'kot-cashier-1',
        kotNumber: 'KOT-PCL-00001',
        orderType: 'PARCEL',
        parcelOrderNumber: 'PCL-20261215-0001',
        cashierName: 'Shibil',
        items: [{ brandName: '8it Cafe', itemName: 'Club Sandwich', quantity: 1 }]
      })
    ]);

    assert.strictEqual(waiterRes.printJobs.length, 1);
    assert.strictEqual(cashierRes.printJobs.length, 1);
    assert.strictEqual(locks.length, 2);
    assert.strictEqual(locks[0], locks[1], 'Both KOTs targeting the same printer must acquire the same printer lock');
    assert.strictEqual(insertedJobs.length, 2);
  });

  it('prevents two agents from claiming jobs for the same printer simultaneously and delivers both in FIFO order', async () => {
    const jobs = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        company_id: COMPANY_ID,
        printer_id: KITCHEN_PRINTER_ID,
        job_type: 'KOT',
        status: 'PENDING',
        attempts_count: 0,
        max_attempts: 3,
        claimed_by_agent_id: null,
        lock_expires_at: null,
        created_at: 1000
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        company_id: COMPANY_ID,
        printer_id: KITCHEN_PRINTER_ID,
        job_type: 'KOT',
        status: 'PENDING',
        attempts_count: 0,
        max_attempts: 3,
        claimed_by_agent_id: null,
        lock_expires_at: null,
        created_at: 1001
      }
    ];

    const capturedSql = [];
    const origConnect = pool.connect;
    pool.connect = async () => ({
      query: async (sql, params = []) => {
        const s = String(sql);
        capturedSql.push(s);

        if (s.includes('FROM print_jobs pj') && s.includes('FOR UPDATE OF pj SKIP LOCKED')) {
          assert.match(s, /NOT EXISTS\s*\(/);
          assert.match(s, /active\.printer_id = pj\.printer_id/);
          assert.match(s, /ORDER BY pj\.created_at ASC, pj\.id ASC/);

          const hasActivePrinterLease = jobs.some(
            (j) => j.printer_id === KITCHEN_PRINTER_ID && j.status === 'CLAIMED'
          );
          if (hasActivePrinterLease) {
            return { rows: [] };
          }
          const next = jobs
            .filter((j) => j.status === 'PENDING')
            .sort((a, b) => a.created_at - b.created_at)
            .slice(0, 1);
          return { rows: next.map((j) => ({ id: j.id })) };
        }

        if (s.includes('UPDATE print_jobs') && s.includes("SET status = 'CLAIMED'")) {
          const jobId = params[3];
          const job = jobs.find((j) => j.id === jobId);
          job.status = 'CLAIMED';
          job.claimed_by_agent_id = params[0];
          job.attempts_count += 1;
          return { rows: [{ ...job, claim_token: params[2], lock_expires_at: new Date(Date.now() + 60000).toISOString() }] };
        }

        if (s.includes('FROM printers') && s.includes('ANY($1::uuid[])')) {
          return {
            rows: [{
              id: KITCHEN_PRINTER_ID,
              printer_code: 'KIT1',
              printer_name: 'Kitchen Printer',
              printer_role: 'KITCHEN_KOT',
              ip_address: '192.168.1.100',
              port: 9100,
              paper_width_mm: 80,
              characters_per_line: 48,
              is_active: true
            }]
          };
        }
        return { rows: [] };
      },
      release: () => {}
    });

    try {
      // 1. Waiter agent claims first KOT
      const waiterClaim = await claimNextPrintJobs({
        companyId: COMPANY_ID,
        agentId: WAITER_AGENT_ID,
        agentDeviceType: 'WAITER_TABLET',
        limit: 1
      });
      assert.strictEqual(waiterClaim.length, 1);
      assert.strictEqual(waiterClaim[0].id, '00000000-0000-4000-8000-000000000001');

      // 2. Cashier agent polling while Waiter's job is actively printing on Kitchen Printer receives []
      const cashierClaimWhileBusy = await claimNextPrintJobs({
        companyId: COMPANY_ID,
        agentId: CASHIER_AGENT_ID,
        agentDeviceType: 'CASHIER_TABLET',
        limit: 1
      });
      assert.strictEqual(cashierClaimWhileBusy.length, 0);

      // 3. Waiter finishes printing Job #1 -> Cashier agent immediately claims Job #2
      jobs[0].status = 'COMPLETED';
      const cashierClaimAfterDone = await claimNextPrintJobs({
        companyId: COMPANY_ID,
        agentId: CASHIER_AGENT_ID,
        agentDeviceType: 'CASHIER_TABLET',
        limit: 1
      });
      assert.strictEqual(cashierClaimAfterDone.length, 1);
      assert.strictEqual(cashierClaimAfterDone[0].id, '00000000-0000-4000-8000-000000000002');
      assert.ok(capturedSql.some((s) => s.includes('pg_advisory_xact_lock')));
    } finally {
      pool.connect = origConnect;
    }
  });
});
