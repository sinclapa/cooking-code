import './functions/feedback.js';
import './functions/comments.js';
import './functions/moderation.js';
import { TableClient } from '@azure/data-tables';

const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING ?? '';
const tablePrefix = process.env.TABLE_ENV === 'preview' ? 'preview' : '';

async function ensureTable(name: string): Promise<void> {
  const client = TableClient.fromConnectionString(connectionString, `${tablePrefix}${name}`);
  try {
    await client.createTable();
  } catch (err: any) {
    if (err?.statusCode !== 409) throw err;
  }
}

try {
  await Promise.all(['ratings', 'comments', 'ratelimits'].map(ensureTable));
} catch (err) {
  console.error(err);
}
