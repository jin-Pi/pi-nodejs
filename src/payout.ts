import * as StellarSdk from "@stellar/stellar-sdk";
import { PiPaymentError } from "./PiPaymentError.js";
import { PaymentDTO } from "./types/index.js";

// A transaction this SDK signed for a payment: what an app needs to recover it after an unknown outcome.
export interface SignedPayout {
  txid: string;
  // Unix seconds on the network's clock: the transaction can't be included in a ledger that closes after it.
  maxTime: number;
  // The signed envelope (base64 XDR). It holds no secret; its sequence number lets it land at most once.
  envelopeXdr: string;
}

// What one PiNetwork instance knows about one payment. Only the rules below read or change it.
export interface PayoutRecord {
  // An operation on this payment running on this instance.
  busy?: "submit" | "resubmit" | "cancel";
  // A transaction sent for this payment that may still land (outcome unknown) or that landed (landed: true) and
  // isn't completed yet.
  sent?: SignedPayout;
  landed?: boolean;
  // The platform confirmed the payment completed.
  completed?: boolean;
  // A cancel request may have been applied without this instance seeing the answer.
  cancelUncertain?: boolean;
}

export const recovery = (sent: SignedPayout) => ({
  txid: sent.txid,
  maxTime: sent.maxTime,
  envelopeXdr: sent.envelopeXdr,
});

const conflict = (paymentId: string, message: string, sent?: SignedPayout) =>
  new PiPaymentError("payment_tx_present", {
    messageOverride: message,
    data: { paymentId, ...(sent && recovery(sent)) },
  });

// Why a new transaction (submitPayment) can't be sent now, or null when it can.
export const refuseFreshSend = (paymentId: string, record: PayoutRecord): PiPaymentError | null => {
  if (record.busy) return busyConflict(paymentId, record);
  if (record.completed) return alreadyCompleted(paymentId);
  if (record.sent) return trackedConflict(paymentId, { ...record, sent: record.sent });
  if (record.cancelUncertain) return cancelUnsettled(paymentId);
  return null;
};

export const cancelUnsettled = (paymentId: string) =>
  conflict(
    paymentId,
    "An earlier cancelPayment for this payment may have been applied: call cancelPayment again to settle it before sending."
  );

// Why the transaction this instance tracks for the payment stands in the way: it paid (complete the payment), or its
// outcome isn't known yet (recover it).
export const trackedConflict = (paymentId: string, record: PayoutRecord & { sent: SignedPayout }) =>
  record.landed
    ? conflict(
        paymentId,
        `Transaction ${record.sent.txid} paid this payment: call completePayment with it instead of sending another.`,
        record.sent
      )
    : unresolvedSend(paymentId, record.sent);

export const busyConflict = (paymentId: string, record: PayoutRecord) =>
  conflict(paymentId, `A ${record.busy} for this payment is already running on this instance: nothing was sent.`);

export const alreadyCompleted = (paymentId: string) =>
  new PiPaymentError("already_completed", {
    messageOverride: "The payment is already completed on the Pi Platform.",
    data: { paymentId },
  });

export const unresolvedSend = (paymentId: string, sent: SignedPayout) =>
  conflict(
    paymentId,
    `The outcome of transaction ${sent.txid} for this payment isn't known yet: resubmitPayment(paymentId, envelopeXdr) ` +
      "to finish it, or after maxTime cancelPayment(paymentId, { envelopeXdr }). Don't send another transaction.",
    sent
  );

export const unknownOutcome = (paymentId: string, sent: SignedPayout) =>
  new PiPaymentError("unknown_error", {
    messageOverride:
      `The outcome of transaction ${sent.txid} isn't known: it may still land until maxTime. Store txid, maxTime and ` +
      "envelopeXdr, then resubmitPayment(paymentId, envelopeXdr), or after maxTime cancelPayment(paymentId, { envelopeXdr }).",
    data: { paymentId, ...recovery(sent) },
  });

export const signedPayout = (transaction: StellarSdk.Transaction): SignedPayout => ({
  txid: transaction.hash().toString("hex"),
  maxTime: Number(transaction.timeBounds?.maxTime ?? 0),
  envelopeXdr: transaction.toEnvelope().toXDR("base64"),
});

// The transaction in envelopeXdr, if it is one this app wallet signed to pay this payment; envelope_mismatch otherwise.
export const parseEnvelope = (
  envelopeXdr: unknown,
  payment: PaymentDTO,
  keypair: StellarSdk.Keypair
): { transaction: StellarSdk.Transaction; signed: SignedPayout } => {
  const mismatch = () => new PiPaymentError("envelope_mismatch", { data: { paymentId: payment.identifier } });
  if (typeof envelopeXdr !== "string" || envelopeXdr === "") throw mismatch();
  let transaction: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction;
  try {
    transaction = StellarSdk.TransactionBuilder.fromXDR(envelopeXdr, payment.network);
  } catch {
    throw mismatch();
  }
  if (!(transaction instanceof StellarSdk.Transaction)) throw mismatch();
  const [operation, ...others] = transaction.operations;
  const signed = signedPayout(transaction);
  const ok =
    transaction.source === keypair.publicKey() &&
    transaction.memo.type === "text" &&
    transaction.memo.value?.toString() === payment.identifier &&
    others.length === 0 &&
    operation?.type === "payment" &&
    operation.destination === payment.to_address &&
    operation.asset.isNative() &&
    Number(operation.amount).toFixed(7) === Number(payment.amount).toFixed(7) &&
    signed.maxTime > 0 &&
    transaction.signatures.some((s) => keypair.verify(transaction.hash(), s.signature()));
  if (!ok) throw mismatch();
  return { transaction, signed };
};

export type ChainStatus = "landed" | "failed" | "expired" | "open";

// Where a signed transaction stands on chain: landed, failed (included without paying), expired (not included and its
// maxTime has passed, so it never can be) or open (not seen yet and still valid).
export const chainStatus = async (horizon: StellarSdk.Horizon.Server, signed: SignedPayout): Promise<ChainStatus> => {
  // The latest ledger is read before the lookup: if the transaction lands in between, the lookup sees it.
  const ledgers = await horizon.ledgers().order("desc").limit(1).call();
  const closedAt = Date.parse(ledgers.records[0]?.closed_at ?? "");
  if (!Number.isFinite(closedAt)) throw new Error("no ledger");
  try {
    const record = await horizon.transactions().transaction(signed.txid).call();
    if (record.hash !== signed.txid) throw new Error("unexpected transaction record");
    return record.successful === true ? "landed" : "failed";
  } catch (err) {
    if (!(err instanceof StellarSdk.NotFoundError)) throw err;
  }
  return closedAt / 1000 > signed.maxTime ? "expired" : "open";
};

export type SendOutcome = { outcome: "landed" } | { outcome: "rejected"; code: string } | { outcome: "unknown" };

// Submits the transaction to Horizon. "rejected" only when Horizon reports result codes, so the transaction wasn't
// applied or was applied without paying (tx_failed); anything else is "unknown".
export const send = async (
  horizon: StellarSdk.Horizon.Server,
  transaction: StellarSdk.Transaction,
  signed: SignedPayout
): Promise<SendOutcome> => {
  try {
    const response = await horizon.submitTransaction(transaction);
    return response.successful === true && response.hash === signed.txid
      ? { outcome: "landed" }
      : { outcome: "unknown" };
  } catch (err) {
    const response = (err as { response?: { status?: number; data?: unknown } })?.response;
    const codes = (response?.data as { extras?: { result_codes?: { transaction?: unknown; operations?: unknown } } })
      ?.extras?.result_codes;
    if (response?.status === 400 && typeof codes?.transaction === "string") {
      const operation = Array.isArray(codes.operations) ? codes.operations.find((c) => c !== "op_success") : undefined;
      return { outcome: "rejected", code: typeof operation === "string" ? operation : codes.transaction };
    }
    return { outcome: "unknown" };
  }
};
