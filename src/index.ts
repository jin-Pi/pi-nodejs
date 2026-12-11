import * as StellarSdk from "@stellar/stellar-sdk";
import { CancelPaymentOptions, NetworkPassphrase, PaymentArgs, PaymentDTO, TransactionData } from "./types/index.js";
import { createPlatformApiClient, isMainnet } from "./utils.js";
import { config } from "./config.js";
import { AxiosInstance, isAxiosError } from "axios";
import { PiPaymentError, PiPaymentErrorCode } from "./PiPaymentError.js";
import { PiPaymentApiCancelError, PiPaymentApiCompleteError, PiPaymentApiCreateError } from "./types/errors.js";
import { SmartContract } from "./subscription.js";
import {
  alreadyCompleted,
  busyConflict,
  cancelUnsettled,
  chainStatus,
  ChainStatus,
  parseEnvelope,
  PayoutRecord,
  recovery,
  refuseFreshSend,
  send,
  trackedConflict,
  SignedPayout,
  signedPayout,
  unknownOutcome,
} from "./payout.js";
import { PiSubscriptionError } from "./PiSubscriptionError.js";

export default class PiNetwork {
  private api: AxiosInstance;
  private myKeypair: StellarSdk.Keypair;
  // One record per payment this instance touched; see payout.ts for the rules.
  private payouts = new Map<string, PayoutRecord>();

  constructor(apiKey: string, walletPrivateSeed: string) {
    this.validateSeedFormat(walletPrivateSeed);
    this.validateApiKey(apiKey);

    this.myKeypair = StellarSdk.Keypair.fromSecret(walletPrivateSeed);
    this.api = createPlatformApiClient(apiKey);
  }

  public createPayment = async (payment: PaymentArgs): Promise<string> => {
    try {
      this.validatePaymentData(payment);

      const response = await this.api.post<PaymentDTO>(`/payments`, { payment });

      return response.data.identifier;
    } catch (err) {
      if (err instanceof PiPaymentError) {
        throw err;
      }

      if (isAxiosError<PiPaymentApiCreateError>(err) && err.response?.data.error) {
        throw new PiPaymentError(err.response?.data.error, {
          messageOverride: err.response.data.error_message,
          data:
            err.response.data.error === "ongoing_payment_found" ? { payment: err.response.data.payment } : undefined,
        });
      }

      throw new PiPaymentError("unknown_error");
    }
  };

  // Sends a new transaction for the payment. Refused (nothing sent) while this instance knows of a transaction for it
  // that may still land or that landed, of an operation on it in progress, of its completion, or of a cancel whose
  // outcome is unknown. An unknown outcome throws unknown_error with txid, maxTime and envelopeXdr to recover with.
  public submitPayment = async (paymentId: string): Promise<string> => {
    const record = this.record(paymentId);
    const refusal = refuseFreshSend(paymentId, record);
    if (refusal) throw refusal;
    record.busy = "submit";
    try {
      const payment = await this.getPayment(paymentId);
      this.refuseClosedPayment(payment, record);
      const horizon = this.getHorizonClient(payment.network);
      const transaction = await this.buildA2UTransaction(horizon, this.transactionData(payment), payment.network);
      const signed = signedPayout(transaction);
      // A completePayment can have finished while the transaction was prepared.
      if (record.completed) throw alreadyCompleted(paymentId);
      this.track(record, signed, false);
      return await this.finishSend(paymentId, record, horizon, transaction, signed);
    } catch (err) {
      throw err instanceof PiPaymentError ? err : new PiPaymentError("unknown_error");
    } finally {
      this.release(paymentId, record);
    }
  };

  // Sends the transaction in envelopeXdr again (from an earlier unknown_error), after checking it on chain: a
  // transaction can land only once, so this can't pay twice. Returns its txid once it landed.
  public resubmitPayment = async (paymentId: string, envelopeXdr: string): Promise<string> => {
    const record = this.record(paymentId);
    if (record.busy) throw busyConflict(paymentId, record);
    if (record.completed) throw alreadyCompleted(paymentId);
    if (record.cancelUncertain) throw cancelUnsettled(paymentId);
    record.busy = "resubmit";
    try {
      const payment = await this.getPayment(paymentId);
      const { transaction, signed } = parseEnvelope(envelopeXdr, payment, this.myKeypair);
      if (record.sent && record.sent.txid !== signed.txid)
        throw trackedConflict(paymentId, { ...record, sent: record.sent });
      if (record.sent?.txid !== signed.txid) this.track(record, signed, false);
      if (payment.status.developer_completed) {
        record.completed = true;
        throw alreadyCompleted(paymentId);
      }
      if (payment.transaction?.txid === signed.txid) return this.landed(record, signed);
      const horizon = this.getHorizonClient(payment.network);
      const status = await this.checkOnChain(paymentId, horizon, signed);
      if (status === "landed") return this.landedFor(payment, record, signed);
      if (status !== "open") throw this.settledUnpaid(paymentId, record, signed, status);
      if (payment.status.cancelled || payment.status.user_cancelled) {
        throw new PiPaymentError("cancelled_payment", {
          messageOverride:
            "The payment is cancelled: the transaction wasn't sent again. It may still land until maxTime.",
          data: { paymentId, ...recovery(signed) },
        });
      }
      return await this.finishSend(paymentId, record, horizon, transaction, signed, payment);
    } catch (err) {
      throw err instanceof PiPaymentError ? err : new PiPaymentError("unknown_error", { data: { paymentId } });
    } finally {
      this.release(paymentId, record);
    }
  };

  public completePayment = async (paymentId: string, txid: string): Promise<PaymentDTO> => {
    try {
      const response = await this.api.post<PaymentDTO>(`/payments/${encodeURIComponent(paymentId)}/complete`, { txid });
      if (response.data?.status?.developer_completed === true) this.markCompleted(paymentId);
      return response.data;
    } catch (err) {
      if (isAxiosError<PiPaymentApiCompleteError>(err) && err.response?.data) {
        if (err.response.data.error === "already_completed") this.markCompleted(paymentId);
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: err.response.data.error_message,
          data:
            err.response.data.error === "verification_failed"
              ? { verificationError: err.response.data.verification_error }
              : undefined,
        });
      }
      throw new PiPaymentError("unknown_error");
    }
  };

  public getPayment = async (paymentId: string): Promise<PaymentDTO> => {
    try {
      const response = await this.api.get<PaymentDTO>(`/payments/${encodeURIComponent(paymentId)}`);
      return response.data;
    } catch (err) {
      if (isAxiosError<{ error: "payment_not_found"; error_message: string }>(err) && err.response?.data.error) {
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: err.response.data.error_message,
        });
      }
      throw new PiPaymentError("unknown_error");
    }
  };

  // Cancels the payment on the Pi Platform. When a transaction was sent for it (an earlier unknown_error), pass its
  // envelopeXdr: the payment is cancelled only once that transaction can no longer pay it (failed, or not on chain
  // after its maxTime).
  public cancelPayment = async (paymentId: string, options?: CancelPaymentOptions): Promise<PaymentDTO> => {
    const record = this.record(paymentId);
    if (record.busy) throw busyConflict(paymentId, record);
    if (record.completed) throw alreadyCompleted(paymentId);
    const envelopeXdr = options?.envelopeXdr;
    if (record.sent && envelopeXdr === undefined) {
      throw new PiPaymentError("payment_tx_present", {
        messageOverride: `Transaction ${record.sent.txid} was sent for this payment: pass its envelopeXdr to cancelPayment so it is checked on chain first.`,
        data: { paymentId, ...recovery(record.sent) },
      });
    }
    record.busy = "cancel";
    try {
      if (envelopeXdr !== undefined) await this.checkCancellable(paymentId, record, envelopeXdr);
      return await this.requestCancel(paymentId, record);
    } catch (err) {
      throw err instanceof PiPaymentError ? err : new PiPaymentError("unknown_error", { data: { paymentId } });
    } finally {
      this.release(paymentId, record);
    }
  };

  public getIncompleteServerPayments = async (): Promise<Array<PaymentDTO>> => {
    try {
      const response = await this.api.get<{ incomplete_server_payments: Array<PaymentDTO> }>(
        "/payments/incomplete_server_payments"
      );
      return response.data.incomplete_server_payments;
    } catch (err) {
      throw new PiPaymentError("unknown_error");
    }
  };

  private record = (paymentId: string): PayoutRecord => {
    let record = this.payouts.get(paymentId);
    if (!record) {
      record = {};
      this.payouts.set(paymentId, record);
    }
    return record;
  };

  // Ends an operation; forgets a record with nothing left in it.
  private release = (paymentId: string, record: PayoutRecord) => {
    record.busy = undefined;
    if (!record.sent && !record.completed && !record.cancelUncertain) this.payouts.delete(paymentId);
  };

  private markCompleted = (paymentId: string) => {
    const record = this.record(paymentId);
    record.completed = true;
    this.track(record, undefined, false);
  };

  private refuseClosedPayment = (payment: PaymentDTO, record: PayoutRecord) => {
    const paymentId = payment.identifier;
    if (payment.status.developer_completed) {
      record.completed = true;
      throw alreadyCompleted(paymentId);
    }
    const txid = payment.transaction?.txid;
    if (txid) throw new PiPaymentError("payment_already_has_linked_txid", { data: { paymentId, txid } });
    if (payment.status.cancelled || payment.status.user_cancelled) {
      throw new PiPaymentError("cancelled_payment", {
        messageOverride: "The payment is cancelled on the Pi Platform.",
        data: { paymentId },
      });
    }
  };

  private transactionData = (payment: PaymentDTO): TransactionData => ({
    amount: payment.amount,
    paymentIdentifier: payment.identifier,
    fromAddress: payment.from_address,
    toAddress: payment.to_address,
  });

  // Sends a signed transaction and applies the outcome to the record.
  private finishSend = async (
    paymentId: string,
    record: PayoutRecord,
    horizon: StellarSdk.Horizon.Server,
    transaction: StellarSdk.Transaction,
    signed: SignedPayout,
    payment?: PaymentDTO
  ): Promise<string> => {
    const result = await send(horizon, transaction, signed);
    if (result.outcome === "landed")
      return payment ? this.landedFor(payment, record, signed) : this.landed(record, signed);
    if (result.outcome === "unknown") throw unknownOutcome(paymentId, signed);
    // A resubmitted envelope can be refused because it already landed (on a replica this one hasn't caught up with).
    if (payment) {
      // This copy was refused, but an earlier copy of the same envelope may still be queued: only the chain decides.
      const status = await this.checkOnChain(paymentId, horizon, signed);
      if (status === "landed") return this.landedFor(payment, record, signed);
      if (status !== "open") throw this.settledUnpaid(paymentId, record, signed, status);
      this.track(record, signed, false);
      throw new PiPaymentError(result.code as PiPaymentErrorCode, { data: { paymentId, ...recovery(signed) } });
    }
    this.track(record, undefined, false);
    throw new PiPaymentError(result.code as PiPaymentErrorCode, { data: { paymentId, txid: signed.txid } });
  };

  private landed = (record: PayoutRecord, signed: SignedPayout): string => {
    this.track(record, signed, true);
    return signed.txid;
  };

  // The transaction this instance tracks for the payment, and whether it landed: always set together.
  private track = (record: PayoutRecord, sent: SignedPayout | undefined, landed: boolean) => {
    record.sent = sent;
    record.landed = sent ? landed : false;
  };

  // A transaction that landed for a payment the platform no longer links to it paid outside the payment.
  private landedFor = (payment: PaymentDTO, record: PayoutRecord, signed: SignedPayout): string => {
    const linkedTxid = payment.transaction?.txid;
    if ((linkedTxid && linkedTxid !== signed.txid) || payment.status.cancelled || payment.status.user_cancelled) {
      this.track(record, undefined, false);
      throw new PiPaymentError("landed_unlinked", {
        data: { paymentId: payment.identifier, txid: signed.txid, ...(linkedTxid && { linkedTxid }) },
      });
    }
    return this.landed(record, signed);
  };

  // failed: on chain without paying, so it never can. expired: Horizon has no record of it after its maxTime, but a
  // lagging replica can miss a landed transaction, so this instance keeps refusing new transactions for the payment
  // until a cancelPayment with the envelope settles it.
  private settledUnpaid = (paymentId: string, record: PayoutRecord, signed: SignedPayout, status: ChainStatus) => {
    if (status === "expired") {
      this.track(record, signed, false);
      return new PiPaymentError("envelope_expired", { data: { paymentId, ...recovery(signed) } });
    }
    this.track(record, undefined, false);
    return new PiPaymentError("tx_failed", {
      messageOverride: "The transaction failed on chain: it paid nothing.",
      data: { paymentId, txid: signed.txid },
    });
  };

  private checkOnChain = async (paymentId: string, horizon: StellarSdk.Horizon.Server, signed: SignedPayout) => {
    try {
      return await chainStatus(horizon, signed);
    } catch {
      throw unknownOutcome(paymentId, signed);
    }
  };

  // Before a cancel with an envelope: the envelope's transaction must not be able to pay the payment any more.
  private checkCancellable = async (paymentId: string, record: PayoutRecord, envelopeXdr: unknown) => {
    const payment = await this.getPayment(paymentId);
    const { signed } = parseEnvelope(envelopeXdr, payment, this.myKeypair);
    if (record.sent && record.sent.txid !== signed.txid)
      throw trackedConflict(paymentId, { ...record, sent: record.sent });
    if (payment.status.developer_completed) {
      record.completed = true;
      throw alreadyCompleted(paymentId);
    }
    const paid = (sent: SignedPayout) =>
      new PiPaymentError("payment_tx_present", {
        messageOverride: `Transaction ${sent.txid} paid this payment: complete it with completePayment instead of cancelling.`,
        data: { paymentId, ...recovery(sent) },
      });
    if (payment.transaction?.txid === signed.txid) {
      this.landed(record, signed);
      throw paid(signed);
    }
    const status = await this.checkOnChain(paymentId, this.getHorizonClient(payment.network), signed);
    if (status === "landed") {
      this.landedFor(payment, record, signed); // landed_unlinked if the platform doesn't link it
      throw paid(signed);
    }
    if (status === "open") {
      this.track(record, signed, false);
      throw new PiPaymentError("payment_tx_present", {
        messageOverride: `Transaction ${signed.txid} may still land until its maxTime: cancel after maxTime has passed.`,
        data: { paymentId, ...recovery(signed) },
      });
    }
    this.track(record, undefined, false);
  };

  private requestCancel = async (paymentId: string, record: PayoutRecord): Promise<PaymentDTO> => {
    let response;
    try {
      response = await this.api.post<PaymentDTO>(`/payments/${encodeURIComponent(paymentId)}/cancel`);
    } catch (err) {
      const answer = isAxiosError<PiPaymentApiCancelError>(err) ? err.response : undefined;
      const status = answer?.status ?? 0;
      if (status >= 400 && status < 500 && typeof answer?.data?.error === "string") {
        const data = answer.data;
        if (data.error === "already_completed") this.markCompleted(paymentId);
        if (data.error === "cancelled_payment") record.cancelUncertain = false;
        throw new PiPaymentError(data.error, {
          messageOverride: data.error_message,
          data:
            data.error === "forbidden" || data.error === "already_completed" || data.error === "cancelled_payment"
              ? { paymentId, payment: data.payment }
              : { paymentId },
        });
      }
      record.cancelUncertain = true;
      throw new PiPaymentError("unknown_error", {
        messageOverride:
          "The cancel request may have been applied: call cancelPayment again (or getPayment) to settle it.",
        data: { paymentId },
      });
    }
    if (response.data?.status?.cancelled === true) {
      record.cancelUncertain = false;
      return response.data;
    }
    // Still open: this request didn't cancel it, and says nothing about an earlier cancel whose outcome is unknown.
    throw new PiPaymentError("unknown_error", {
      messageOverride: "The Pi Platform answered the cancel, but the payment is still open.",
      data: { paymentId, payment: response.data },
    });
  };

  private validateApiKey = (apiKey: unknown) => {
    if (!apiKey) throw new PiPaymentError("missing_api_key");
    if (typeof apiKey !== "string") throw new PiPaymentError("api_key_not_string");
  };

  private validateSeedFormat = (seed: unknown) => {
    if (!seed) throw new PiPaymentError("missing_wallet_private_seed");
    if (typeof seed !== "string") throw new PiPaymentError("wallet_private_seed_not_string");
    if (!seed.startsWith("S")) throw new PiPaymentError("wallet_private_seed_not_starts_with_S");
    if (seed.length !== 56) throw new PiPaymentError("wallet_private_seed_not_56_chars_long");
    if (!StellarSdk.StrKey.isValidEd25519SecretSeed(seed)) throw new PiPaymentError("invalid_wallet_private_seed");
  };

  private validatePaymentData = (paymentData: unknown) => {
    if (typeof paymentData !== "object" || paymentData === null) throw new PiPaymentError("payment_data_not_object");
    if (!("amount" in paymentData)) throw new PiPaymentError("missing_amount");
    if (typeof paymentData.amount !== "number") throw new PiPaymentError("amount_not_number");
    if (!("memo" in paymentData)) throw new PiPaymentError("missing_memo");
    if (typeof paymentData.memo !== "string") throw new PiPaymentError("memo_not_string");
    if (!("metadata" in paymentData)) throw new PiPaymentError("missing_metadata");
    if (typeof paymentData.metadata !== "object" || paymentData.metadata === null)
      throw new PiPaymentError("metadata_not_object");
    if (!("uid" in paymentData)) throw new PiPaymentError("missing_uid");
    if (typeof paymentData.uid !== "string") throw new PiPaymentError("uid_not_string");
  };

  private getHorizonClient = (network: NetworkPassphrase) => {
    const serverUrl = isMainnet(network)
      ? config.PI_BACKEND_HORIZON_MAINNET_URL
      : config.PI_BACKEND_HORIZON_TESTNET_URL;
    return new StellarSdk.Horizon.Server(serverUrl);
  };

  private buildA2UTransaction = async (
    piHorizon: StellarSdk.Horizon.Server,
    transactionData: TransactionData,
    network: NetworkPassphrase
  ): Promise<StellarSdk.Transaction> => {
    if (transactionData.fromAddress !== this.myKeypair.publicKey()) {
      throw new PiPaymentError("private_seed_mismatch");
    }

    const myAccount = await piHorizon.loadAccount(this.myKeypair.publicKey());
    const baseFee = await piHorizon.fetchBaseFee();

    const paymentOperation = StellarSdk.Operation.payment({
      destination: transactionData.toAddress,
      asset: StellarSdk.Asset.native(),
      amount: transactionData.amount.toString(),
    });

    const transaction = new StellarSdk.TransactionBuilder(myAccount, {
      fee: baseFee.toString(),
      networkPassphrase: network,
      timebounds: await piHorizon.fetchTimebounds(config.PI_BACKEND_HORIZON_DEFAULT_TIMEBOUNDS),
    })
      .addOperation(paymentOperation)
      .addMemo(StellarSdk.Memo.text(transactionData.paymentIdentifier))
      .build();

    transaction.sign(this.myKeypair);
    return transaction;
  };
}

export { PiPaymentError, SmartContract, PiSubscriptionError };
export type { CancelPaymentOptions } from "./types/index.js";
export type {
  IntegerInput,
  ProcessMode,
  ProcessOptions,
  ProcessResult,
  ProcessSubmitResult,
} from "./types/subscription.js";
export type { PiSubscriptionErrorCode } from "./PiSubscriptionError.js";
