import { invoke } from '@tauri-apps/api/core';
import type {
  BreezSdk,
  SdkEvent,
  PrepareSendPaymentResponse,
} from '@breeztech/breez-sdk-spark/web';
import { BREEZ_API_KEY } from '../constants.local';
import { guardConversionPayments } from './conversionSpendGuard';
import { withSparkBalanceLock } from './sparkBalanceLock';

export interface OnchainSendEstimate {
  amount: number;
  ark_fee: number;
  cashu_fee: number;
  total_cost: number;
  bridging_invoice: string;
  order_id?: string;
  order_token?: string;
}

export interface SparkDepositResponse {
  address: string;
  amount_sats: number;
  net_receive_sats: number;
  estimated_fee_sats: number;
  quote_id: string;
  order_id?: string;
  order_token?: string;
}

export interface OnchainLimits {
  min_sats: number;
  max_sats: number;
}

interface SparkConfigResponse {
  api_key: string | null;
  network: string;
  mnemonic: string;
  wallet_id: string;
}

interface CashuMeltQuoteResponse {
  quote_id: string;
  cashu_fee: number;
  total_melt: number;
}

interface MeltToSparkResponse {
  tx_id: string;
  sats_paid: number;
  cashu_fee: number;
}

interface PrepareOnchainReceiveResponse {
  tx_id: string;
  address: string;
  amount_sats: number;
}

interface PrepareMintFromSparkResponse {
  tx_id: string;
  quote_id: string;
  invoice: string;
  amount_sats: number;
}

let wasmInitialized = false;
let wasmInitPromise: Promise<void> | null = null;
let sdkInstance: BreezSdk | null = null;
let sdkWalletId: string | null = null;
let sdkConnectPromise: Promise<BreezSdk> | null = null;
let sdkListenerId: string | null = null;
let isSweeping = false;
let lastKnownDepositTxid: string | null = null;
let cachedStaticBitcoinAddress: { walletId: string; address: string } | null = null;

type SparkEventCallback = (event: SdkEvent) => void;
const eventSubscribers = new Set<SparkEventCallback>();

export const subscribeToSparkEvents = (cb: SparkEventCallback): (() => void) => {
  eventSubscribers.add(cb);
  return () => {
    eventSubscribers.delete(cb);
  };
};

type BreezSdkModule = typeof import('@breeztech/breez-sdk-spark/web');
let breezModulePromise: Promise<BreezSdkModule> | null = null;

function loadBreezSdkModule(): Promise<BreezSdkModule> {
  if (!breezModulePromise) {
    breezModulePromise = import('@breeztech/breez-sdk-spark/web').catch((err) => {
      breezModulePromise = null;
      throw err;
    });
  }
  return breezModulePromise;
}

async function ensureWasmInitialized(): Promise<BreezSdkModule> {
  const breez = await loadBreezSdkModule();
  if (wasmInitialized) return breez;
  if (!wasmInitPromise) {
    wasmInitPromise = breez
      .default()
      .then(() => {
        wasmInitialized = true;
      })
      .catch((err) => {
        wasmInitPromise = null;
        throw err;
      });
  }
  await wasmInitPromise;
  return breez;
}

export async function getSparkSdk(): Promise<BreezSdk> {
  if (sdkInstance && sdkWalletId) {
    return sdkInstance;
  }

  if (sdkConnectPromise) {
    return sdkConnectPromise;
  }

  sdkConnectPromise = (async () => {
    try {
      const [breez, cfg] = await Promise.all([
        ensureWasmInitialized(),
        invoke<SparkConfigResponse>('spark_get_config'),
      ]);

      if (sdkInstance && sdkWalletId === cfg.wallet_id) {
        return sdkInstance;
      }

      if (sdkInstance) {
        try {
          await sdkInstance.disconnect();
        } catch {
          // Ignore disconnect errors on stale instance
        }
        sdkInstance = null;
        sdkWalletId = null;
      }

      const resolvedApiKey = (cfg.api_key || BREEZ_API_KEY || '').trim();
      if (!resolvedApiKey) {
        throw new Error(
          'Missing Breez API key. Please set BREEZ_API_KEY in constants.local.ts.'
        );
      }

      const network = cfg.network === 'regtest' ? 'regtest' : 'mainnet';
      const sdkConfig = breez.defaultConfig(network);
      sdkConfig.apiKey = resolvedApiKey;
      sdkConfig.maxDepositClaimFee = {
        onchain: {
          type: 'networkRecommended',
          leewaySatPerVbyte: 15,
        },
        proportionalPpm: 15000,
      };

      const builder = await breez.SdkBuilder.new(sdkConfig, { type: 'mnemonic', mnemonic: cfg.mnemonic })
        .withDefaultStorage(`bitnotes_spark_${cfg.wallet_id}`);
      const sdk = await builder.withPaymentObserver({
        beforeSend: guardConversionPayments,
        afterSend: async () => { },
      }).build();

      sdkListenerId = await sdk.addEventListener({
        onEvent: async (event: SdkEvent) => {
          if (event.type === 'claimedDeposits' && event.claimedDeposits.length > 0) {
            lastKnownDepositTxid = event.claimedDeposits[0].txid;
          }
          for (const sub of eventSubscribers) {
            try {
              sub(event);
            } catch (e) {
              console.warn('Spark event subscriber error:', e);
            }
          }
        },
      });

      sdkInstance = sdk;
      sdkWalletId = cfg.wallet_id;
      return sdk;
    } finally {
      sdkConnectPromise = null;
    }
  })();

  return sdkConnectPromise;
}

export async function disconnectSparkSdk(): Promise<void> {
  const instance = sdkInstance;
  const listenerId = sdkListenerId;
  sdkInstance = null;
  sdkWalletId = null;
  sdkListenerId = null;
  sdkConnectPromise = null;
  cachedStaticBitcoinAddress = null;

  if (instance) {
    try {
      if (listenerId) {
        await instance.removeEventListener(listenerId).catch(() => { });
      }
      await instance.disconnect();
    } catch (e) {
      console.warn('Error disconnecting Spark SDK:', e);
    }
  }
}

let cachedLimits: { data: OnchainLimits; timestamp: number } | null = null;

export const getOnchainSendLimits = async (): Promise<OnchainLimits> => {
  if (cachedLimits && Date.now() - cachedLimits.timestamp < 60_000) {
    return cachedLimits.data;
  }
  try {
    const limits = await invoke<OnchainLimits>('spark_get_limits');
    cachedLimits = { data: limits, timestamp: Date.now() };
    return limits;
  } catch {
    return { min_sats: 2_500, max_sats: 100_000_000 };
  }
};

const sparkIsSending = async (): Promise<boolean> => {
  try {
    return await invoke<boolean>('spark_is_sending');
  } catch {
    // A locked wallet or unavailable journal must never release reserved funds.
    return true;
  }
};

function extractSendFeeQuoteSats(prep: PrepareSendPaymentResponse, speed: 'fast' | 'medium' | 'slow' = 'medium'): number {
  if (prep.paymentMethod.type === 'bitcoinAddress') {
    const quote = prep.paymentMethod.feeQuote;
    const selected =
      speed === 'fast'
        ? quote.speedFast
        : speed === 'slow'
          ? quote.speedSlow
          : quote.speedMedium;
    return Number(selected.userFeeSat + selected.l1BroadcastFeeSat);
  }
  if (prep.paymentMethod.type === 'bolt11Invoice') {
    return Number((prep.paymentMethod.sparkTransferFeeSats ?? 0) + prep.paymentMethod.lightningFeeSats);
  }
  if (prep.paymentMethod.type === 'sparkAddress' || prep.paymentMethod.type === 'sparkInvoice') {
    return Number(prep.paymentMethod.fee);
  }
  return 0;
}

function waitForSparkEventOrDelay(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const unsubscribe = subscribeToSparkEvents((event) => {
      if (event.type === 'paymentSucceeded' || event.type === 'claimedDeposits') {
        finish();
      }
    });
    const timer = setTimeout(finish, delayMs);
  });
}

async function waitForSparkBalance(
  sdk: BreezSdk,
  targetSats: number,
  maxAttempts: number,
): Promise<number> {
  let currentBalance = 0;
  const delaysMs = [300, 500, 1000];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await sdk.syncWallet({}).catch(() => { });
    const info = await sdk.getInfo({ ensureSynced: false });
    currentBalance = Number(info.balanceSats);
    if (currentBalance >= targetSats) {
      return currentBalance;
    }
    const waitMs = delaysMs[Math.min(attempt, delaysMs.length - 1)];
    await waitForSparkEventOrDelay(waitMs);
  }
  return currentBalance;
}

export const estimateOnChainSendSpark = async (
  address: string,
  amountSats: number,
  mintUrl: string
): Promise<OnchainSendEstimate> => {
  const [cleanAddress, limits, sdk] = await Promise.all([
    invoke<string>('spark_validate_address', { address }),
    getOnchainSendLimits(),
    getSparkSdk(),
  ]);
  if (amountSats < limits.min_sats) {
    throw new Error(`Minimum on-chain send amount is ${limits.min_sats.toLocaleString()} sats.`);
  }
  if (amountSats > limits.max_sats) {
    throw new Error(`Maximum on-chain send amount is ${limits.max_sats.toLocaleString()} sats.`);
  }

  const [info, recFees] = await Promise.all([
    sdk.getInfo({ ensureSynced: false }),
    sdk.recommendedFees().catch(() => null),
  ]);
  const existingSparkBalance = Number(info.balanceSats);

  const estimateCoopExitFee = () => {
    // Calculate the SSP cooperative exit fee using Breez's coop_exit parameters:
    //   user_fee = 750 sats base (or 0.25% for larger exits)
    //   l1_broadcast_fee (medium) = max(minimumFee + 3, halfHourFee + 2) * 250 vB
    if (recFees) {
      const minFeeRate = Math.max(1, Number(recFees.minimumFee || 1));
      const halfHourRate = Math.max(
        minFeeRate + 3,
        Number(recFees.halfHourFee || recFees.fastestFee || 4) + 2
      );
      const estimatedL1BroadcastFee = halfHourRate * 250;
      const estimatedUserServiceFee = Math.max(750, Math.ceil(amountSats * 0.0025));
      const safetyBuffer = 150;
      return estimatedL1BroadcastFee + estimatedUserServiceFee + safetyBuffer;
    }
    return Math.max(1850, Math.ceil(amountSats * 0.005));
  };

  let sparkL1FeeSats = 0;
  if (existingSparkBalance >= amountSats) {
    try {
      const prep = await sdk.prepareSendPayment({
        paymentRequest: { type: 'input', input: cleanAddress },
        amount: BigInt(amountSats),
        feePolicy: 'feesExcluded',
      });
      sparkL1FeeSats = extractSendFeeQuoteSats(prep, 'medium');
    } catch {
      sparkL1FeeSats = estimateCoopExitFee();
    }
  } else {
    // Local Spark balance is < amountSats (normal Cashu-funded case), so prepareSendPayment
    // would fail with insufficient balance; use the already-fetched recommended fees directly.
    sparkL1FeeSats = estimateCoopExitFee();
  }

  const targetSparkBalance = amountSats + sparkL1FeeSats;
  const neededFromCashu = Math.max(100, targetSparkBalance - existingSparkBalance);

  let lnReceive = await sdk.receivePayment({
    paymentMethod: {
      type: 'bolt11Invoice',
      description: 'BitNotes On-Chain Send Bridge',
      amountSats: neededFromCashu,
      expirySecs: 3600,
    },
  });

  let sparkLnReceiveFee = Number(lnReceive.fee);
  if (sparkLnReceiveFee > 0) {
    // Ensure the net amount landing in Spark after any SSP LN receive fee still covers amountSats + sparkL1FeeSats
    lnReceive = await sdk.receivePayment({
      paymentMethod: {
        type: 'bolt11Invoice',
        description: 'BitNotes On-Chain Send Bridge',
        amountSats: neededFromCashu + sparkLnReceiveFee,
        expirySecs: 3600,
      },
    });
    sparkLnReceiveFee = Number(lnReceive.fee);
  }

  const totalSparkFee = sparkL1FeeSats + sparkLnReceiveFee;

  const meltQuote = await invoke<CashuMeltQuoteResponse>('spark_quote_cashu_melt', {
    bridgingInvoice: lnReceive.paymentRequest,
    mintUrl,
  });

  const totalCost = amountSats + totalSparkFee + meltQuote.cashu_fee;

  return {
    amount: amountSats,
    ark_fee: totalSparkFee,
    cashu_fee: meltQuote.cashu_fee,
    total_cost: totalCost,
    bridging_invoice: lnReceive.paymentRequest,
  };
};

export const executeOnChainSendSpark = async (
  bridgingInvoice: string,
  address: string,
  amountSats: number,
  mintUrl: string,
  estimatedSparkFeeSats = 0
): Promise<string> => {
  let shouldSweepAfter = false;
  let caughtErr: unknown = null;
  let resultTxid = '';

  try {
    resultTxid = await withSparkBalanceLock(async () => {
      const [cleanAddress, sdk] = await Promise.all([
        invoke<string>('spark_validate_address', { address }),
        getSparkSdk(),
      ]);

      // Step 1: Melt Cashu proofs to pay our local self-custodial Spark BOLT11 invoice
      const meltRes = await invoke<MeltToSparkResponse>('spark_melt_to_spark', {
        bridgingInvoice,
        address: cleanAddress,
        amountSats,
        sparkFeeSats: estimatedSparkFeeSats,
        mintUrl,
      });

      let totalCashuFee = meltRes.cashu_fee;
      let broadcastAttempted = false;
      const sendStartedAt = Math.floor(Date.now() / 1000) - 60;

      try {
        // Step 2: Wait for Spark wallet to register the incoming Lightning balance
        const expectedBalance = amountSats + Math.max(0, Math.floor(estimatedSparkFeeSats * 0.5));
        let currentBalance = await waitForSparkBalance(sdk, expectedBalance, 25);

        if (currentBalance < amountSats) {
          const syncedInfo = await sdk.getInfo({ ensureSynced: true });
          currentBalance = Number(syncedInfo.balanceSats);
        }

        // Step 3: Always prepare with feePolicy: 'feesExcluded' so the receiver is guaranteed
        // to receive the exact `amountSats` inputted by the user.
        let prep = await sdk.prepareSendPayment({
          paymentRequest: { type: 'input', input: cleanAddress },
          amount: BigInt(amountSats),
          feePolicy: 'feesExcluded',
        });

        let confirmationSpeed: 'fast' | 'medium' | 'slow' = 'medium';
        const mediumFee = extractSendFeeQuoteSats(prep, 'medium');
        const slowFee = extractSendFeeQuoteSats(prep, 'slow');

        if (amountSats + mediumFee > currentBalance) {
          if (amountSats + slowFee <= currentBalance) {
            confirmationSpeed = 'slow';
          } else {
            // Live SSP cooperative exit fee exceeds our bridged buffer:
            // top up the exact deficit from Cashu (with a strict safety cap).
            const deficitSats = Math.max(100, amountSats + mediumFee - currentBalance + 50);
            const maxTopupSats = Math.min(5000, Math.max(2000, Math.ceil(amountSats * 0.1)));
            if (deficitSats > maxTopupSats) {
              throw new Error(
                `On-chain network fee increased by ${deficitSats.toLocaleString()} sats, exceeding the ${maxTopupSats.toLocaleString()} sat safety cap. Please request a fresh estimate.`
              );
            }
            const topupReceive = await sdk.receivePayment({
              paymentMethod: {
                type: 'bolt11Invoice',
                description: 'BitNotes On-Chain Fee Top-Up',
                amountSats: deficitSats,
                expirySecs: 600,
              },
            });
            const topupLnFee = Number(topupReceive.fee);
            const finalTopupInvoice =
              topupLnFee > 0
                ? (
                  await sdk.receivePayment({
                    paymentMethod: {
                      type: 'bolt11Invoice',
                      description: 'BitNotes On-Chain Fee Top-Up',
                      amountSats: deficitSats + topupLnFee,
                      expirySecs: 600,
                    },
                  })
                ).paymentRequest
                : topupReceive.paymentRequest;

            const topupRes = await invoke<MeltToSparkResponse>('spark_topup_for_send', {
              topupInvoice: finalTopupInvoice,
              mintUrl,
              maxTopupSats: maxTopupSats + 500,
            });
            totalCashuFee += topupRes.cashu_fee;

            currentBalance = await waitForSparkBalance(sdk, amountSats + mediumFee, 20);

            prep = await sdk.prepareSendPayment({
              paymentRequest: { type: 'input', input: cleanAddress },
              amount: BigInt(amountSats),
              feePolicy: 'feesExcluded',
            });
            confirmationSpeed = 'medium';
          }
        }

        broadcastAttempted = true;
        const sendRes = await sdk.sendPayment({
          prepareResponse: prep,
          options: {
            type: 'bitcoinAddress',
            confirmationSpeed,
          },
        });

        const payment = sendRes.payment;
        let l1Txid = payment.id;
        if (payment.details?.type === 'withdraw' && payment.details.txId) {
          l1Txid = payment.details.txId;
        }

        const actualSparkFee = Number(payment.fees);

        await invoke<void>('spark_finalize_onchain_send', {
          txId: meltRes.tx_id,
          txid: l1Txid,
          finalSparkFeeSats: actualSparkFee,
          cashuFeeSats: totalCashuFee,
          failed: false,
        });

        shouldSweepAfter = true;
        return l1Txid;
      } catch (err) {
        if (broadcastAttempted) {
          // Broadcast was attempted; check Spark payment history before deciding whether it failed.
          try {
            await sdk.syncWallet({});
            const { payments } = await sdk.listPayments({
              typeFilter: ['send'],
              fromTimestamp: sendStartedAt,
              limit: 20,
            });
            const matched = payments.find(
              (p) =>
                p.details?.type === 'withdraw' &&
                Number(p.amount) === amountSats
            );
            if (matched && matched.status === 'completed') {
              const recoveredTxid =
                matched.details?.type === 'withdraw' && matched.details.txId
                  ? matched.details.txId
                  : matched.id;
              await invoke<void>('spark_finalize_onchain_send', {
                txId: meltRes.tx_id,
                txid: recoveredTxid,
                finalSparkFeeSats: Number(matched.fees),
                cashuFeeSats: totalCashuFee,
                failed: false,
              }).catch(() => { });
              shouldSweepAfter = true;
              return recoveredTxid;
            }
            if (matched && matched.status === 'pending') {
              // Genuinely pending on Spark: keep SendOnchain Pending for reconciliation; do NOT sweep or mark Failed.
              console.warn('Spark L1 broadcast is pending; leaving transaction pending for reconciliation:', err);
              throw err;
            }
            if (!matched) {
              // No Spark withdraw record found — verify whether funds actually left Spark before leaving Pending.
              const syncedInfo = await sdk.getInfo({ ensureSynced: true });
              const remainingBalance = Number(syncedInfo.balanceSats);
              if (remainingBalance < amountSats) {
                console.warn('Spark L1 broadcast outcome is uncertain (balance already debited); leaving transaction pending:', err);
                throw err;
              }
              // Funds are still intact in Spark: broadcast failed before debiting, so fall through to mark Failed & sweep back to Cashu.
            }
          } catch (checkErr) {
            if (checkErr === err) throw err;
            // Could not verify with Spark — keep Pending so reconciliation settles it safely.
            console.warn('Could not verify Spark L1 broadcast status; leaving transaction pending:', checkErr);
            throw err;
          }
        }

        console.error('Spark L1 broadcast failed before dispatch; initiating self-healing sweep back to Cashu:', err);
        await invoke<void>('spark_finalize_onchain_send', {
          txId: meltRes.tx_id,
          txid: null,
          finalSparkFeeSats: null,
          cashuFeeSats: null,
          failed: true,
        }).catch(() => { });

        shouldSweepAfter = true;
        throw err;
      } finally {
        await invoke<void>('spark_clear_sending').catch(() => { });
      }
    });
  } catch (err) {
    caughtErr = err;
  }

  if (shouldSweepAfter) {
    if (caughtErr) {
      let sweptBack = false;
      try {
        sweptBack = await sweepSparkToCashu(mintUrl);
      } catch (sweepErr) {
        console.warn('Immediate rollback sweep deferred to background processor:', sweepErr);
      }
      const baseMsg = caughtErr instanceof Error ? caughtErr.message : String(caughtErr);
      const recoveryNote = sweptBack
        ? ' Your Bitcoin was automatically returned to your wallet.'
        : ' Your Bitcoin is being returned to your wallet — check History shortly or use Settings → Wallet Management → Recover On-Chain Bridge.';
      caughtErr = new Error(`${baseMsg}.${recoveryNote}`);
    } else {
      sweepSparkToCashu(mintUrl).catch(() => { });
    }
  }

  if (caughtErr) {
    throw caughtErr;
  }
  return resultTxid;
};

/**
 * Fetches the wallet's reusable static Bitcoin boarding address from Spark without creating
 * a pending on-chain transaction record in History.
 */
export const getStaticBitcoinAddressSpark = async (): Promise<string> => {
  const sdk = await getSparkSdk();
  const currentWalletId = sdkWalletId ?? '';
  if (
    cachedStaticBitcoinAddress &&
    cachedStaticBitcoinAddress.walletId === currentWalletId &&
    cachedStaticBitcoinAddress.address
  ) {
    return cachedStaticBitcoinAddress.address;
  }

  const receiveRes = await sdk.receivePayment({
    paymentMethod: {
      type: 'bitcoinAddress',
      newAddress: false,
    },
  });
  const address = receiveRes.paymentRequest;
  if (currentWalletId && address) {
    cachedStaticBitcoinAddress = { walletId: currentWalletId, address };
  }
  claimUnclaimedDeposits(sdk).catch(() => {});
  return address;
};

export const getDepositAddressSpark = async (
  amountSats: number,
  mintUrl: string
): Promise<SparkDepositResponse> => {
  const [limits, sdk] = await Promise.all([
    getOnchainSendLimits(),
    getSparkSdk(),
  ]);
  if (amountSats < limits.min_sats) {
    throw new Error(`Minimum on-chain deposit is ${limits.min_sats.toLocaleString()} sats.`);
  }

  const [receiveRes, recFees] = await Promise.all([
    sdk.receivePayment({
      paymentMethod: {
        type: 'bitcoinAddress',
        newAddress: false,
      },
    }),
    sdk.recommendedFees().catch(() => null),
  ]);

  const bitcoinAddress = receiveRes.paymentRequest;

  // Estimate the Spark L1 deposit claim fee (~165 vB tree-creation tx) + Lightning sweep fee to Cashu
  // so the BIP-21 QR/URI includes the fee and the user receives the full `amountSats` they requested.
  let sparkClaimFeeSats = Number(receiveRes.fee || 0);
  if (sparkClaimFeeSats <= 0) {
    if (recFees) {
      const claimFeeRate = Math.max(2, Number(recFees.fastestFee || recFees.halfHourFee || 2));
      sparkClaimFeeSats = Math.max(330, claimFeeRate * 165);
    } else {
      sparkClaimFeeSats = 350;
    }
  }

  const sweepFeeSats = Math.max(15, Math.ceil((amountSats + sparkClaimFeeSats) * 0.005));
  const estimatedFeeSats = sparkClaimFeeSats + sweepFeeSats;
  const totalDepositSats = amountSats + estimatedFeeSats;

  const prep = await invoke<PrepareOnchainReceiveResponse>('spark_prepare_onchain_receive', {
    address: bitcoinAddress,
    amountSats,
    mintUrl,
  });

  // Trigger a non-blocking check for any unclaimed deposits
  claimUnclaimedDeposits(sdk).catch(() => { });

  return {
    address: bitcoinAddress,
    amount_sats: totalDepositSats,
    net_receive_sats: amountSats,
    estimated_fee_sats: estimatedFeeSats,
    quote_id: prep.tx_id,
  };
};

async function claimUnclaimedDeposits(sdkInstanceOverride?: BreezSdk): Promise<string | null> {
  const sdk = sdkInstanceOverride || (await getSparkSdk());
  const { deposits } = await sdk.listUnclaimedDeposits({});
  let claimedTxid: string | null = null;

  for (const dep of deposits) {
    try {
      const res = await sdk.claimDeposit({
        txid: dep.txid,
        vout: dep.vout,
        maxFee: {
          onchain: {
            type: 'networkRecommended',
            leewaySatPerVbyte: 25,
          },
          proportionalPpm: 25000,
        },
      });
      claimedTxid = dep.txid;
      lastKnownDepositTxid = dep.txid;
      if (
        res.outcome.type === 'settled' &&
        res.outcome.payment.details?.type === 'deposit' &&
        res.outcome.payment.details.txId
      ) {
        claimedTxid = res.outcome.payment.details.txId;
        lastKnownDepositTxid = claimedTxid;
      }
    } catch (e) {
      console.warn(`Spark deposit ${dep.txid}:${dep.vout} not yet claimable:`, e);
    }
  }

  return claimedTxid;
}

async function findRecentDepositInfo(
  sdk: BreezSdk
): Promise<{ txid: string | null; claimFeeSats: number }> {
  let txid: string | null = lastKnownDepositTxid;
  let claimFeeSats = 0;
  try {
    const { payments } = await sdk.listPayments({
      typeFilter: ['receive'],
      limit: 10,
    });
    for (const p of payments) {
      if (p.details?.type === 'deposit') {
        if (!txid && p.details.txId) {
          txid = p.details.txId;
        }
        claimFeeSats = Number(p.fees || 0);
        break;
      }
    }
  } catch {
    // Ignore listPayments errors
  }
  return { txid, claimFeeSats };
}

async function sweepSparkToCashu(preferredMintUrl?: string): Promise<boolean> {
  return withSparkBalanceLock(() => sweepSparkToCashuLocked(preferredMintUrl));
}

async function sweepSparkToCashuLocked(preferredMintUrl?: string): Promise<boolean> {
  if (isSweeping) return false;
  if (await sparkIsSending()) return false;

  isSweeping = true;
  try {
    const sdk = await getSparkSdk();
    await sdk.syncWallet({}).catch(() => { });
    await claimUnclaimedDeposits(sdk).catch(() => { });

    const info = await sdk.getInfo({ ensureSynced: true });
    const balanceSats = Number(info.balanceSats);

    // Minimum threshold to sweep into Cashu
    if (balanceSats < 100) {
      return false;
    }

    const { txid: depositTxid, claimFeeSats } = await findRecentDepositInfo(sdk);

    // Reserve a routing fee buffer so Spark can pay the Cashu mint's BOLT11 invoice.
    // If Spark quotes a higher live Lightning fee, automatically abort the unpaid mint quote
    // and retry with the exact required fee buffer so stranded funds always sweep back safely.
    const fallbackBuffers = [
      Math.max(15, Math.ceil(balanceSats * 0.005)),
      Math.max(30, Math.ceil(balanceSats * 0.015)),
      Math.max(75, Math.ceil(balanceSats * 0.03)),
      Math.max(150, Math.ceil(balanceSats * 0.06)),
    ];
    let feeBuffer = fallbackBuffers[0];
    let mintPrep: PrepareMintFromSparkResponse | null = null;
    let sendPrep: PrepareSendPaymentResponse | null = null;

    for (let attempt = 0; attempt < fallbackBuffers.length; attempt++) {
      const mintAmount = balanceSats - feeBuffer;
      if (mintAmount < 1) {
        return false;
      }
      const totalReceiveFee = claimFeeSats + (balanceSats - mintAmount);

      const candidateMintPrep = await invoke<PrepareMintFromSparkResponse>('spark_prepare_mint_from_spark', {
        amountSats: mintAmount,
        mintUrl: preferredMintUrl ?? null,
        txId: null,
        txid: depositTxid,
        address: null,
        feeSats: totalReceiveFee,
      });

      try {
        const candidateSendPrep = await sdk.prepareSendPayment({
          paymentRequest: { type: 'input', input: candidateMintPrep.invoice },
        });
        const actualFee = extractSendFeeQuoteSats(candidateSendPrep);
        if (mintAmount + actualFee > balanceSats) {
          await invoke<void>('spark_abort_unpaid_mint_from_spark', {
            txId: candidateMintPrep.tx_id,
          }).catch(() => { });
          const nextBuffer = Math.max(actualFee + 5, fallbackBuffers[attempt + 1] ?? actualFee + 10);
          if (nextBuffer <= feeBuffer || attempt === fallbackBuffers.length - 1) {
            throw new Error(`Insufficient Spark balance (${balanceSats} sats) to cover Lightning sweep fee (${actualFee} sats)`);
          }
          feeBuffer = nextBuffer;
          continue;
        }
        mintPrep = candidateMintPrep;
        sendPrep = candidateSendPrep;
        break;
      } catch (prepErr) {
        // Payment was never dispatched; safe to detach the unpaid quote.
        await invoke<void>('spark_abort_unpaid_mint_from_spark', {
          txId: candidateMintPrep.tx_id,
        }).catch(() => { });
        const nextFallback = fallbackBuffers[attempt + 1];
        if (nextFallback && nextFallback > feeBuffer && balanceSats - nextFallback >= 1) {
          feeBuffer = nextFallback;
          continue;
        }
        throw prepErr;
      }
    }

    if (!mintPrep || !sendPrep) {
      return false;
    }

    // Do not abort/wipe the quoted transaction if sendPayment throws after dispatch:
    // the Lightning payment may still settle on the mint, and background reconciliation
    // will mint it if paid or expire it cleanly if unpaid.
    await sdk.sendPayment({
      prepareResponse: sendPrep,
    });

    const completed = await completeMintFromSparkWithRetry(mintPrep.tx_id, depositTxid);

    if (completed) {
      lastKnownDepositTxid = null;
    }

    return completed;
      } finally {
        isSweeping = false;
      }
    }

const COMPLETE_MINT_RETRY_DELAYS_MS = [500, 1000, 1500, 2000, 2500, 3000, 4000];

    async function completeMintFromSparkWithRetry(
      txId: string,
      txid: string | null
    ): Promise<boolean> {
      for (const delayMs of COMPLETE_MINT_RETRY_DELAYS_MS) {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        try {
          const completed = await invoke<boolean>('spark_complete_mint_from_spark', {
            txId,
            txid,
          });
          if (completed) {
            return true;
          }
        } catch (err: unknown) {
          console.warn('Retrying spark_complete_mint_from_spark after transient error:', err);
        }
      }
      return false;
    }

    interface PendingSendOnchainTx {
      id: string;
      status: string;
      amount: number;
      timestamp: number;
      tx_type?: { SendOnchain?: { cashu_fee?: number } };
    }

    async function reconcilePendingOnchainSends(): Promise<boolean> {
      const txs = await invoke<PendingSendOnchainTx[]>('get_transactions').catch(() => []);
      const pendingSends = txs.filter(
        (tx) => tx.status === 'Pending' && tx.tx_type && 'SendOnchain' in tx.tx_type
      );
      if (pendingSends.length === 0) return false;

      const sdk = await getSparkSdk();
      await sdk.syncWallet({}).catch(() => { });
      const info = await sdk.getInfo({ ensureSynced: false }).catch(() => null);
      const sparkBalance = info ? Number(info.balanceSats) : 0;
      const nowSec = Math.floor(Date.now() / 1000);
      const oldestTs = Math.min(...pendingSends.map((t) => t.timestamp)) - 3600;
      const { payments } = await sdk.listPayments({
        typeFilter: ['send'],
        fromTimestamp: Math.max(0, oldestTs),
        limit: 50,
      });

      let changed = false;
      for (const tx of pendingSends) {
        const matched = payments.find(
          (p) =>
            p.details?.type === 'withdraw' &&
            Number(p.amount) === tx.amount &&
            Number(p.timestamp) >= tx.timestamp - 600
        );
        if (matched?.status === 'completed') {
          const txid =
            matched.details?.type === 'withdraw' && matched.details.txId
              ? matched.details.txId
              : matched.id;
          await invoke<void>('spark_finalize_onchain_send', {
            txId: tx.id,
            txid,
            finalSparkFeeSats: Number(matched.fees),
            cashuFeeSats: tx.tx_type?.SendOnchain?.cashu_fee ?? 0,
            failed: false,
          }).catch(() => { });
          changed = true;
        } else if (
          matched?.status === 'failed' ||
          (!matched && nowSec - tx.timestamp > 90 && sparkBalance >= tx.amount)
        ) {
          await invoke<void>('spark_finalize_onchain_send', {
            txId: tx.id,
            txid: null,
            finalSparkFeeSats: null,
            cashuFeeSats: null,
            failed: true,
          }).catch(() => { });
          changed = true;
        }
      }
      return changed;
    }

    export async function recoverSparkBalance(
      preferredMintUrl?: string
    ): Promise<{ balanceSats: number; swept: boolean; error?: string }> {
      try {
        const sdk = await getSparkSdk();
        await sdk.syncWallet({}).catch(() => { });
        await claimUnclaimedDeposits(sdk).catch(() => { });
        const info = await sdk.getInfo({ ensureSynced: true });
        const balanceSats = Number(info.balanceSats);
        if (balanceSats < 100) {
          return { balanceSats, swept: false };
        }
        const swept = await sweepSparkToCashu(preferredMintUrl);
        return { balanceSats, swept };
      } catch (err: unknown) {
        return {
          balanceSats: 0,
          swept: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    export async function syncAndSweepSpark(defaultMintUrl?: string): Promise<boolean> {
      if (isSweeping) return false;
      if (await sparkIsSending()) return false;

      try {
        const reconciled = await reconcilePendingOnchainSends().catch(() => false);
        const swept = await sweepSparkToCashu(defaultMintUrl);
        return reconciled || swept;
      } catch (err) {
        console.warn('Spark sync/sweep failed:', err);
        return false;
      }
    }
