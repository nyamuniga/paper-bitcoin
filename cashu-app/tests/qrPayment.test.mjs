import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { generateSecretKey, getPublicKey } from 'nostr-tools';

const qrPaymentUrl = new URL('../src/services/qrPayment.ts', import.meta.url).href;
const nostrUrl = new URL('../node_modules/nostr-tools/lib/esm/index.js', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === qrPaymentUrl) {
      if (specifier === 'nostr-tools') {
        return {
          url:
            'data:text/javascript,' +
            encodeURIComponent(`
              import { finalizeEvent as realFinalize, generateSecretKey as realGen } from '${nostrUrl}';
              export const finalizeEvent = realFinalize;
              export const generateSecretKey = () => {
                const secret = realGen();
                globalThis.__qrPay.secrets.push(secret);
                return secret;
              };
              export class SimplePool {
                ensureRelay(url, opts) { return globalThis.__qrPay.connect(url, opts); }
                destroy() { globalThis.__qrPay.destroyed++; }
              }
            `),
          shortCircuit: true,
        };
      }
      if (specifier.startsWith('./')) {
        return next(new URL(specifier + '.ts', context.parentURL).href, context);
      }
    }
    return next(specifier, context);
  },
});

const { deliverQrPayment } = await import(qrPaymentUrl);

const tick = () => new Promise(resolve => setImmediate(resolve));
const sampleToken = () =>
  'cashuA' +
  Buffer.from(
    JSON.stringify({
      unit: 'sat',
      token: [
        {
          mint: 'https://mint.example',
          proofs: [{ amount: 100, id: '009a1f293253e41e', secret: 's', C: '02' + '11'.repeat(32) }],
        },
      ],
    }),
  ).toString('base64url');
const recipientPubkey = getPublicKey(generateSecretKey());

function fixture() {
  const f = {
    destroyed: 0,
    secrets: [],
    publishedTo: [],
    connect: async url => ({
      url,
      publish: async () => {
        f.publishedTo.push(url);
      },
    }),
  };
  globalThis.__qrPay = f;
  return f;
}

test('deliverQrPayment resolves on first relay acceptance without waiting for a stalled relay', async () => {
  const f = fixture();
  let releaseSlow;
  f.connect = url => {
    if (url === 'wss://slow.example') {
      return new Promise(resolve => {
        releaseSlow = () =>
          resolve({
            url,
            publish: async () => {
              f.publishedTo.push(url);
            },
          });
      });
    }
    return Promise.resolve({
      url,
      publish: async () => {
        f.publishedTo.push(url);
      },
    });
  };

  const delivery = deliverQrPayment(sampleToken(), 'req-1', {
    pubkey: recipientPubkey,
    relays: ['wss://fast.example', 'wss://slow.example'],
  });
  const outcome = await Promise.race([delivery.then(() => 'delivered'), tick().then(() => 'pending')]);
  assert.equal(outcome, 'delivered');
  assert.deepEqual(f.publishedTo, ['wss://fast.example']);
  assert.equal(f.destroyed, 0);

  // Background fan-out finishes and cleans up sockets + ephemeral secret once slow relay settles.
  releaseSlow();
  await tick();
  await tick();
  assert.deepEqual(f.publishedTo, ['wss://fast.example', 'wss://slow.example']);
  assert.equal(f.destroyed, 1);
  assert.equal(f.secrets.length, 1);
  assert.ok(f.secrets[0].every(b => b === 0));
});

test('deliverQrPayment rejects with connect error and cleans up when all relays fail to connect', async () => {
  const f = fixture();
  f.connect = async () => {
    throw new Error('dial timeout');
  };

  await assert.rejects(
    deliverQrPayment(sampleToken(), 'req-2', {
      pubkey: recipientPubkey,
      relays: ['wss://down-1.example', 'wss://down-2.example'],
    }),
    /Cannot connect to the receiver/,
  );
  await tick();
  assert.equal(f.destroyed, 1);
  assert.ok(f.secrets[0].every(b => b === 0));
});

test('deliverQrPayment rejects with relay rejection error and cleans up when all publishes fail', async () => {
  const f = fixture();
  f.connect = async url => ({
    url,
    publish: async () => {
      throw new Error('blocked: rate limit');
    },
  });

  await assert.rejects(
    deliverQrPayment(sampleToken(), 'req-3', {
      pubkey: recipientPubkey,
      relays: ['wss://reject-1.example', 'wss://reject-2.example'],
    }),
    /relays did not accept the payment/,
  );
  await tick();
  assert.equal(f.destroyed, 1);
  assert.ok(f.secrets[0].every(b => b === 0));
});

test('deliverQrPayment cleans up immediately when no relays are supplied', async () => {
  const f = fixture();
  await assert.rejects(
    deliverQrPayment(sampleToken(), 'req-4', { pubkey: recipientPubkey, relays: [] }),
    /Cannot connect to the receiver/,
  );
  assert.equal(f.destroyed, 1);
  assert.ok(f.secrets[0].every(b => b === 0));
});
