import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

test('quoteRecoveryAdapter exposes typed inspectQuote and restoreTxFromQuote commands', () => {
  const adapterSource = fs.readFileSync(
    path.join(appRoot, 'src/services/quoteRecoveryAdapter.ts'),
    'utf8',
  );
  assert.match(adapterSource, /invoke<QuoteInspection>\('inspect_quote'/);
  assert.match(adapterSource, /invoke<QuoteRestoreOutcome>\('restore_tx_from_quote'/);
});

test('RestoreWalletForm preview displays npub and never displays nsec', () => {
  const formSource = fs.readFileSync(
    path.join(appRoot, 'src/components/auth/RestoreWalletForm.tsx'),
    'utf8',
  );
  assert.match(formSource, /resolvedNpub/);
  assert.doesNotMatch(formSource, /nsecEncode/);
  assert.doesNotMatch(formSource, /customNostrKeyHex\s*}/);
});

test('RestoreQuoteModal uses MintBalancePicker, defaults to auto, and uses shared UI primitives', () => {
  const modalSource = fs.readFileSync(
    path.join(appRoot, 'src/components/settings/RestoreQuoteModal.tsx'),
    'utf8',
  );
  assert.match(modalSource, /from '\.\.\/shared\/BottomSheet'/);
  assert.match(modalSource, /from '\.\.\/shared\/FormField'/);
  assert.match(modalSource, /from '\.\.\/shared\/MintBalancePicker'/);
  assert.match(modalSource, /from '\.\.\/shared\/PrimaryActionButton'/);
  assert.match(modalSource, /from '\.\.\/shared\/IconButton'/);
  assert.match(modalSource, /inspectQuote\(activeMintUrl, cleanQuote, 'auto'\)/);
  assert.doesNotMatch(modalSource, /Quote Type/);
});
