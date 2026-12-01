import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizePhone,
  normalizeEmail,
  detectSharedContacts,
  mergeRecords,
  syncAndMergeClients,
} from '../src/merger.js';

const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

describe('normalizePhone', () => {
  it('normalizes valid Russian phone formats to +7XXXXXXXXXX', () => {
    assert.equal(normalizePhone('8 999 123 45 67'), '+79991234567');
    assert.equal(normalizePhone('+7 (999) 123-45-67'), '+79991234567');
    assert.equal(normalizePhone('9005551212'), '+79005551212');
    assert.equal(normalizePhone('8 (916) 445 56 67'), '+79164455667');
  });

  it('rejects invalid phone values', () => {
    assert.equal(normalizePhone('123'), null);
    assert.equal(normalizePhone('abc'), null);
    assert.equal(normalizePhone('не указан'), null);
    assert.equal(normalizePhone(''), null);
    assert.equal(normalizePhone(null), null);
  });
});

describe('normalizeEmail', () => {
  it('trims and lowercases valid emails', () => {
    assert.equal(normalizeEmail('  BOB@site.ru  '), 'bob@site.ru');
    assert.equal(normalizeEmail('ivan@x.ru'), 'ivan@x.ru');
  });

  it('rejects invalid emails', () => {
    assert.equal(normalizeEmail(''), null);
    assert.equal(normalizeEmail('not-an-email'), null);
    assert.equal(normalizeEmail(null), null);
  });
});

describe('mergeRecords (unit)', () => {
  it('merges transitively, drops spam & empty records, filters shared contacts, and preserves personal contacts on 3+ records of the same client', () => {
    const crm = [
      // Same person (Ivan) on 3 records via ivan@x.ru — MUST NOT be flagged as shared!
      { id: 'L1', name: 'Иван Петров', phone: '8 999 123 45 67', email: 'ivan@x.ru', amount: 1000, updated_at: '2026-10-01T10:00:00Z', status: 'active' },
      { id: 'L11', name: 'Иван Петров (актуальн)', phone: '', email: 'ivan@x.ru', amount: 150, updated_at: '2026-10-07T10:00:00Z', status: 'active' },
      // Transitive chain Anna: L3 <-> C2 <-> L4
      { id: 'L3', name: 'Анна Волкова', phone: '+79160000001', email: 'anna@mail.ru', amount: 300, updated_at: '2026-10-01T10:00:00Z', status: 'active' },
      { id: 'L4', name: 'Анна (рабочий)', phone: '+79165550000', email: 'anna.work@corp.ru', amount: 900, updated_at: '2026-10-06T10:00:00Z', status: 'active' },
      // Dropped: no contacts + spam
      { id: 'L9', name: 'Без контактов', phone: '', email: '', amount: 999, updated_at: '2026-10-01T10:00:00Z', status: 'active' },
      { id: 'L17', name: 'Спам бот', phone: '+79995550077', email: 'spam@bot.ru', amount: 500, updated_at: '2026-10-05T10:00:00Z', status: 'spam' },
      // Shared phone trap (+74951234567) across 3 different people
      { id: 'L13', name: 'Сотрудник A', phone: '+74951234567', email: 'a@corp.ru', amount: 100, updated_at: '2026-10-02T10:00:00Z', status: 'active' },
      { id: 'L14', name: 'Сотрудник B', phone: '+74951234567', email: 'b@corp.ru', amount: 200, updated_at: '2026-10-03T10:00:00Z', status: 'active' },
    ];

    const erp = [
      { code: 'C1', full_name: 'Петров Иван', contacts: { phones: ['+7 (999) 123-45-67'], emails: ['ivan@x.ru'] }, balance: 500, changed: '2026-10-02T10:00:00Z' },
      { code: 'C2', full_name: 'Волкова А.', contacts: { phones: ['+79160000001', '+79165550000'], emails: [] }, balance: 700, changed: '2026-10-05T10:00:00Z' },
      { code: 'C9', full_name: 'Сотрудник C', contacts: { phones: ['+74951234567'], emails: ['c@corp.ru'] }, balance: 300, changed: '2026-10-04T10:00:00Z' },
    ];

    const res1 = mergeRecords(crm, erp);
    const res2 = mergeRecords(crm, erp);

    // Idempotency
    assert.deepEqual(res1, res2);

    assert.deepEqual(res1.stats, {
      crm_fetched: 8,
      erp_fetched: 3,
      records_dropped: 2,
      duplicates_merged: 4,
      unique_clients: 4,
    });

    // Сотрудник A (amount=100 < 200) must be filtered out; B (200) and C (300) kept
    assert.ok(!res1.clients.some((c) => c.name === 'Сотрудник A'));
    assert.ok(res1.clients.some((c) => c.name === 'Сотрудник B'));
    assert.ok(res1.clients.some((c) => c.name === 'Сотрудник C'));

    const ivan = res1.clients.find((c) => c.emails.includes('ivan@x.ru'));
    assert.equal(ivan.name, 'Иван Петров (актуальн)');
    assert.equal(ivan.amount, 1650);
    assert.deepEqual(ivan.phones, ['+79991234567']);
    assert.deepEqual(ivan.sources, ['crm', 'erp']);

    const anna = res1.clients.find((c) => c.phones.includes('+79160000001'));
    assert.equal(anna.name, 'Анна (рабочий)');
    assert.equal(anna.amount, 1900);
    assert.deepEqual(anna.phones, ['+79160000001', '+79165550000']);
    assert.deepEqual(anna.emails, ['anna.work@corp.ru', 'anna@mail.ru']);
    assert.deepEqual(anna.sources, ['crm', 'erp']);

    // Shared phone must not appear in any client's phones
    for (const client of res1.clients) {
      assert.ok(!client.phones.includes('+74951234567'));
    }
  });

  it('does not falsely flag identical {phone, email} repeated 3+ times for the same client', () => {
    const crm = [
      { id: '1', name: 'Ольга', phone: '+79990001111', email: 'olga@x.ru', amount: 100, updated_at: '2026-10-01T10:00:00Z', status: 'active' },
      { id: '2', name: 'Ольга Новая', phone: '+79990001111', email: 'olga@x.ru', amount: 200, updated_at: '2026-10-03T10:00:00Z', status: 'active' },
    ];
    const erp = [
      { code: 'C1', full_name: 'Ольга 1С', contacts: { phones: ['+79990001111'], emails: ['olga@x.ru'] }, balance: 300, changed: '2026-10-02T10:00:00Z' },
    ];

    const res = mergeRecords(crm, erp);
    assert.equal(res.stats.unique_clients, 1);
    assert.equal(res.stats.duplicates_merged, 2);
    assert.deepEqual(res.clients[0], {
      name: 'Ольга Новая',
      phones: ['+79990001111'],
      emails: ['olga@x.ru'],
      amount: 600,
      sources: ['crm', 'erp'],
    });
  });
});

describe('syncAndMergeClients (live API integration)', () => {
  it('fetches live CRM + ERP data and produces exact expected stats and schema', async () => {
    const token = process.env.API_TOKEN;
    if (!token) return;

    const result1 = await syncAndMergeClients({ token });
    const result2 = await syncAndMergeClients({ token });

    // Strict idempotency
    assert.deepEqual(result1, result2);

    // Strict top-level keys
    assert.deepEqual(Object.keys(result1).sort(), ['clients', 'stats']);

    assert.deepEqual(result1.stats, {
      crm_fetched: 17,
      erp_fetched: 11,
      records_dropped: 5,
      duplicates_merged: 7,
      unique_clients: 9,
    });

    // Shared contacts must be excluded and every client must have final amount >= 200
    for (const c of result1.clients) {
      assert.deepEqual(Object.keys(c).sort(), ['amount', 'emails', 'name', 'phones', 'sources']);
      assert.ok(!c.phones.includes('+74951234567'), 'shared phone leaked');
      assert.ok(!c.emails.includes('info@bestcompany.ru'), 'shared email leaked');
      assert.ok(c.phones.length > 0 || c.emails.length > 0, 'client has no contacts');
      assert.ok(c.amount >= 200, `client ${c.name} has amount ${c.amount} < 200`);
    }

    // Verify key merged clients
    const ivan = result1.clients.find((c) => c.emails.includes('ivan@x.ru'));
    assert.equal(ivan.name, 'Иван Петров (актуальн)');
    assert.equal(ivan.amount, 1650);

    const anna = result1.clients.find((c) => c.phones.includes('+79160000001'));
    assert.equal(anna.name, 'Анна (рабочий)');
    assert.equal(anna.amount, 1900);
  });
});
