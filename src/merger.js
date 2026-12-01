const DEFAULT_CRM_URL = 'https://test.ooobs.ru/api/v3/crm';
const DEFAULT_ERP_URL = 'https://test.ooobs.ru/api/v3/erp';
const DEFAULT_MIN_CLIENT_AMOUNT = 200;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Normalize a Russian phone number to +7XXXXXXXXXX.
 * Returns null for invalid values.
 */
export function normalizePhone(raw) {
  if (raw === null || raw === undefined) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 11 && (digits[0] === '7' || digits[0] === '8')) {
    return `+7${digits.slice(1)}`;
  }
  if (digits.length === 10) {
    return `+7${digits}`;
  }
  return null;
}

/**
 * Normalize an email address (trim + lowercase) and validate basic format.
 * Returns null for invalid values.
 */
export function normalizeEmail(raw) {
  if (raw === null || raw === undefined) return null;
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized || !EMAIL_RE.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * Disjoint Set Union (Union-Find) for transitive entity resolution.
 */
class DisjointSet {
  constructor(size) {
    this.parent = Array.from({ length: size }, (_, i) => i);
    this.rank = new Uint32Array(size);
  }

  find(x) {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]];
      x = this.parent[x];
    }
    return x;
  }

  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra] < this.rank[rb]) {
      this.parent[ra] = rb;
    } else if (this.rank[ra] > this.rank[rb]) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] += 1;
    }
  }
}

/**
 * Fetch all pages from a paginated source endpoint using total_pages.
 */
export async function fetchAllPages(baseUrl, token, fetchImpl = fetch) {
  const headers = { 'X-Auth-Token': token };

  const fetchPage = async (page) => {
    const url = new URL(baseUrl);
    url.searchParams.set('page', String(page));
    const response = await fetchImpl(url.toString(), { headers });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url.toString()}: HTTP ${response.status}`);
    }
    return response.json();
  };

  const firstPage = await fetchPage(1);
  const items = Array.isArray(firstPage.items) ? [...firstPage.items] : [];
  const totalPages = Number(firstPage.total_pages) || 1;

  if (totalPages > 1) {
    const restPages = [];
    for (let p = 2; p <= totalPages; p += 1) {
      restPages.push(fetchPage(p));
    }
    const pagesData = await Promise.all(restPages);
    for (const pageData of pagesData) {
      if (Array.isArray(pageData.items)) {
        items.push(...pageData.items);
      }
    }
  }

  return items;
}

/**
 * Convert raw CRM and ERP records into a unified internal format,
 * dropping spam and records with neither a valid phone nor a valid email.
 */
function prepareRecords(crmItems, erpItems) {
  const validRecords = [];
  let recordsDropped = 0;

  for (const item of crmItems) {
    if (String(item.status ?? '').trim().toLowerCase() === 'spam') {
      recordsDropped += 1;
      continue;
    }

    const phones = new Set();
    const emails = new Set();
    const phone = normalizePhone(item.phone);
    const email = normalizeEmail(item.email);
    if (phone) phones.add(phone);
    if (email) emails.add(email);

    if (phones.size === 0 && emails.size === 0) {
      recordsDropped += 1;
      continue;
    }

    validRecords.push({
      source: 'crm',
      name: String(item.name ?? '').trim(),
      phones,
      emails,
      amount: Number(item.amount) || 0,
      updatedAt: Date.parse(item.updated_at) || 0,
    });
  }

  for (const item of erpItems) {
    const phones = new Set();
    const emails = new Set();

    const rawPhones = Array.isArray(item.contacts?.phones) ? item.contacts.phones : [];
    const rawEmails = Array.isArray(item.contacts?.emails) ? item.contacts.emails : [];

    for (const rawPhone of rawPhones) {
      const phone = normalizePhone(rawPhone);
      if (phone) phones.add(phone);
    }
    for (const rawEmail of rawEmails) {
      const email = normalizeEmail(rawEmail);
      if (email) emails.add(email);
    }

    if (phones.size === 0 && emails.size === 0) {
      recordsDropped += 1;
      continue;
    }

    validRecords.push({
      source: 'erp',
      name: String(item.full_name ?? '').trim(),
      phones,
      emails,
      amount: Number(item.balance) || 0,
      updatedAt: Date.parse(item.changed) || 0,
    });
  }

  return { validRecords, recordsDropped };
}

/**
 * Detect shared/service contacts (e.g., company reception phone, info@...)
 * without hardcoding values and without falsely flagging personal contacts
 * that simply appear on 3+ records of the same client.
 *
 * Strategy:
 * 1. Build a map from each typed contact key ("phone:..." / "email:...") to record indices.
 * 2. Build preliminary clusters using only "safe" contacts (appearing in < threshold records).
 * 3. For any candidate contact appearing in >= threshold records, count how many distinct
 *    preliminary clusters linked by it have at least one OTHER contact (indicating distinct
 *    personal identities). If >= threshold distinct identities are bridged, mark it shared.
 */
export function detectSharedContacts(records, threshold = 3) {
  const contactToRecords = new Map();

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    for (const phone of rec.phones) {
      const key = `phone:${phone}`;
      if (!contactToRecords.has(key)) contactToRecords.set(key, []);
      contactToRecords.get(key).push(i);
    }
    for (const email of rec.emails) {
      const key = `email:${email}`;
      if (!contactToRecords.has(key)) contactToRecords.set(key, []);
      contactToRecords.get(key).push(i);
    }
  }

  // Step 1: Cluster records using only contacts with frequency < threshold
  const safeDsu = new DisjointSet(records.length);
  for (const indices of contactToRecords.values()) {
    if (indices.length < threshold) {
      for (let j = 1; j < indices.length; j += 1) {
        safeDsu.union(indices[0], indices[j]);
      }
    }
  }

  // Step 2: Evaluate candidate contacts (frequency >= threshold)
  const sharedPhones = new Set();
  const sharedEmails = new Set();

  for (const [key, indices] of contactToRecords.entries()) {
    if (indices.length < threshold) continue;

    // Group the candidate's records by preliminary safe cluster and collect other contacts
    const clusterOtherContacts = new Map();
    for (const idx of indices) {
      const root = safeDsu.find(idx);
      if (!clusterOtherContacts.has(root)) {
        clusterOtherContacts.set(root, new Set());
      }
      const otherSet = clusterOtherContacts.get(root);
      const rec = records[idx];
      for (const p of rec.phones) {
        const k = `phone:${p}`;
        if (k !== key) otherSet.add(k);
      }
      for (const e of rec.emails) {
        const k = `email:${e}`;
        if (k !== key) otherSet.add(k);
      }
    }

    const distinctOtherSignatures = new Set();
    for (const otherSet of clusterOtherContacts.values()) {
      if (otherSet.size > 0) {
        distinctOtherSignatures.add(Array.from(otherSet).sort().join('|'));
      }
    }

    if (distinctOtherSignatures.size >= threshold) {
      if (key.startsWith('phone:')) {
        sharedPhones.add(key.slice('phone:'.length));
      } else if (key.startsWith('email:')) {
        sharedEmails.add(key.slice('email:'.length));
      }
    }
  }

  return { sharedPhones, sharedEmails };
}

/**
 * Pure, deterministic, idempotent merge of raw CRM and ERP records.
 * Excludes merged clients with final amount < minClientAmount (default 200),
 * while counting duplicates_merged BEFORE the min-amount filter.
 */
export function mergeRecords(crmItems, erpItems, { minClientAmount = DEFAULT_MIN_CLIENT_AMOUNT } = {}) {
  const crmFetched = crmItems.length;
  const erpFetched = erpItems.length;

  const { validRecords, recordsDropped } = prepareRecords(crmItems, erpItems);
  const { sharedPhones, sharedEmails } = detectSharedContacts(validRecords, 3);

  // Build final Union-Find over valid records using only non-shared contacts
  const dsu = new DisjointSet(validRecords.length);
  const firstRecordByContact = new Map();

  for (let i = 0; i < validRecords.length; i += 1) {
    const rec = validRecords[i];

    for (const phone of rec.phones) {
      if (sharedPhones.has(phone)) continue;
      const key = `phone:${phone}`;
      if (firstRecordByContact.has(key)) {
        dsu.union(firstRecordByContact.get(key), i);
      } else {
        firstRecordByContact.set(key, i);
      }
    }

    for (const email of rec.emails) {
      if (sharedEmails.has(email)) continue;
      const key = `email:${email}`;
      if (firstRecordByContact.has(key)) {
        dsu.union(firstRecordByContact.get(key), i);
      } else {
        firstRecordByContact.set(key, i);
      }
    }
  }

  // Group records by connected component
  const groups = new Map();
  for (let i = 0; i < validRecords.length; i += 1) {
    const root = dsu.find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(validRecords[i]);
  }

  const clients = [];
  for (const group of groups.values()) {
    const phones = new Set();
    const emails = new Set();
    const sources = new Set();
    let amount = 0;
    let latestRecord = group[0];

    for (const rec of group) {
      amount += rec.amount;
      sources.add(rec.source);

      for (const phone of rec.phones) {
        if (!sharedPhones.has(phone)) phones.add(phone);
      }
      for (const email of rec.emails) {
        if (!sharedEmails.has(email)) emails.add(email);
      }

      if (rec.updatedAt > latestRecord.updatedAt) {
        latestRecord = rec;
      }
    }

    // Avoid floating point drift if fractional amounts ever occur
    const roundedAmount = Math.round(amount * 100) / 100;

    clients.push({
      name: latestRecord.name,
      phones: Array.from(phones).sort(),
      emails: Array.from(emails).sort(),
      amount: roundedAmount,
      sources: Array.from(sources).sort(),
    });
  }

  // Count duplicates merged strictly BEFORE applying the min-amount ("мелочёвка") filter
  const duplicatesMerged = validRecords.length - groups.size;

  // Exclude merged clients whose final amount is below the threshold
  const filteredClients = clients.filter((c) => c.amount >= minClientAmount);

  // Deterministic ordering across runs for strict idempotency
  filteredClients.sort((a, b) => {
    const keyA = a.phones[0] || a.emails[0] || a.name;
    const keyB = b.phones[0] || b.emails[0] || b.name;
    return keyA.localeCompare(keyB, 'ru');
  });

  const uniqueClients = filteredClients.length;

  return {
    clients: filteredClients,
    stats: {
      crm_fetched: crmFetched,
      erp_fetched: erpFetched,
      records_dropped: recordsDropped,
      duplicates_merged: duplicatesMerged,
      unique_clients: uniqueClients,
    },
  };
}

/**
 * Fetch data from both CRM and ERP APIs and return the merged result.
 */
export async function syncAndMergeClients(options = {}) {
  const token = options.token ?? process.env.API_TOKEN;
  if (!token) {
    throw new Error('API_TOKEN environment variable is required');
  }

  const crmUrl = options.crmUrl ?? process.env.CRM_API_URL ?? DEFAULT_CRM_URL;
  const erpUrl = options.erpUrl ?? process.env.ERP_API_URL ?? DEFAULT_ERP_URL;
  const fetchImpl = options.fetchImpl ?? fetch;

  const [crmItems, erpItems] = await Promise.all([
    fetchAllPages(crmUrl, token, fetchImpl),
    fetchAllPages(erpUrl, token, fetchImpl),
  ]);

  return mergeRecords(crmItems, erpItems);
}
