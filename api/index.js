import { syncAndMergeClients } from '../src/merger.js';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }

  try {
    const result = await syncAndMergeClients();
    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
}
