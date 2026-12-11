import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import PiNetwork, { PiPaymentError } from "../src/index.js";
import { config } from "../src/config.js";
import type { PaymentDTO } from "../src/types/index.js";

// One emulator for the Pi Platform API and a Horizon backed by a small ledger: it applies a posted transaction (or
// refuses it as Stellar Core would: wrong sequence, past maxTime), keeps the transactions it applied, and pays the
// destination. Each case controls how an answer goes missing (applied but the connection drops, not applied at all,
// held open) and when the ledger's close time passes a transaction's maxTime.

const appWallet = StellarSdk.Keypair.random();
const user = StellarSdk.Keypair.random();
const PAYMENT_ID = "payout-1";
const AMOUNT = 1.5;
const START = Date.UTC(2030, 0, 1) / 1000;

type Mode = "apply" | "applyThenDrop" | "drop" | "hold" | "otherHash" | "refuseFee";
type CancelMode = "apply" | "drop" | "stillOpen" | "hold";

let server: http.Server;
let payment: PaymentDTO;
let sequence: bigint;
let closeTime: number;
let ledger: number;
let applied: Map<string, { memo: string; amount: string; ledger: number }>;
let posts: { transactions: number; cancels: number };
let submitMode: Mode;
let cancelMode: CancelMode;
let held: (() => void)[];
let reached: (() => void) | undefined;
// When set, GET /fee_stats (while submitPayment prepares its transaction) is held open.
let holdPreparation: boolean;

const freshPayment = (): PaymentDTO => ({
  identifier: PAYMENT_ID,
  user_uid: "user-uid",
  amount: AMOUNT,
  memo: "Payout",
  metadata: {},
  from_address: appWallet.publicKey(),
  to_address: user.publicKey(),
  direction: "app_to_user",
  status: {
    developer_approved: true,
    transaction_verified: false,
    developer_completed: false,
    cancelled: false,
    user_cancelled: false,
  },
  transaction: null,
  created_at: "2030-01-01T00:00:00Z",
  network: "Pi Testnet",
});

const paidTimes = () => [...applied.values()].filter((t) => t.memo === PAYMENT_ID).length;

// Stellar Core's checks for this case: the next sequence number and the validity window.
const applyTransaction = (envelope: string): { status: number; body: unknown } => {
  const tx = new StellarSdk.Transaction(envelope, "Pi Testnet");
  const hash = tx.hash().toString("hex");
  const refuse = (code: string) => ({
    status: 400,
    body: { status: 400, extras: { result_codes: { transaction: code } } },
  });
  if (BigInt(tx.sequence) !== sequence + 1n) return refuse("tx_bad_seq");
  if (Number(tx.timeBounds?.maxTime) < closeTime) return refuse("tx_too_late");
  sequence += 1n;
  ledger += 1;
  const op = tx.operations[0] as StellarSdk.Operation.Payment;
  applied.set(hash, { memo: String(tx.memo.value), amount: op.amount, ledger });
  return { status: 200, body: { hash, successful: true, ledger, envelope_xdr: envelope } };
};

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json", Date: new Date(closeTime * 1000).toUTCString() });
  res.end(JSON.stringify(body));
};

const waitHere = () =>
  new Promise<void>((resolve) => {
    held.push(resolve);
    reached?.();
  });

const handle = async (req: http.IncomingMessage, body: string, res: http.ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://stub");
  const route = `${req.method} ${url.pathname}`;
  const base = url.origin;
  const links = { self: { href: base }, next: { href: base }, prev: { href: base } };

  if (route === `GET /v2/payments/${PAYMENT_ID}`) return json(res, 200, payment);
  if (route === `POST /v2/payments/${PAYMENT_ID}/complete`) {
    const { txid } = JSON.parse(body) as { txid: string };
    const tx = applied.get(txid);
    if (!tx || tx.memo !== PAYMENT_ID) return json(res, 400, { error: "verification_failed", error_message: "no" });
    payment = { ...payment, status: { ...payment.status, transaction_verified: true, developer_completed: true } };
    payment.transaction = { txid, verified: true, _link: "" };
    return json(res, 200, payment);
  }
  if (route === `POST /v2/payments/${PAYMENT_ID}/cancel`) {
    posts.cancels += 1;
    if (cancelMode === "hold") await waitHere();
    if (payment.status.cancelled) {
      return json(res, 400, { error: "cancelled_payment", error_message: "Payment already cancelled", payment });
    }
    if (cancelMode === "drop") return void req.socket.destroy();
    if (cancelMode === "stillOpen") return json(res, 200, payment);
    payment = { ...payment, status: { ...payment.status, cancelled: true } };
    return json(res, 200, payment);
  }
  if (route === `GET /accounts/${appWallet.publicKey()}`) {
    return json(res, 200, {
      id: appWallet.publicKey(),
      account_id: appWallet.publicKey(),
      sequence: sequence.toString(),
      subentry_count: 0,
      balances: [{ asset_type: "native", balance: "100.0000000" }],
      signers: [],
      thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
      flags: {},
      data: {},
      _links: {},
    });
  }
  if (route === "GET /fee_stats") {
    if (holdPreparation) await waitHere();
    return json(res, 200, { last_ledger_base_fee: "100000" });
  }
  if (route === "GET /ledgers") {
    const record = { sequence: ledger, closed_at: new Date(closeTime * 1000).toISOString(), _links: {} };
    return json(res, 200, { _links: links, _embedded: { records: [record] } });
  }
  if (req.method === "GET" && url.pathname.startsWith("/transactions/")) {
    const hash = url.pathname.slice("/transactions/".length);
    const tx = applied.get(hash);
    if (!tx) return json(res, 404, { status: 404, title: "Resource Missing" });
    return json(res, 200, { id: hash, hash, successful: true, ledger: tx.ledger, memo: tx.memo, _links: {} });
  }
  if (route === "POST /transactions") {
    posts.transactions += 1;
    const envelope = new URLSearchParams(body).get("tx") ?? "";
    if (submitMode === "hold") await waitHere();
    if (submitMode === "drop") return void req.socket.destroy();
    // This node refuses the copy (e.g. surge pricing) without applying it.
    if (submitMode === "refuseFee") {
      return json(res, 400, { status: 400, extras: { result_codes: { transaction: "tx_insufficient_fee" } } });
    }
    const answer = applyTransaction(envelope);
    if (submitMode === "applyThenDrop") return void req.socket.destroy();
    if (submitMode === "otherHash") return json(res, 200, { hash: "ab".repeat(32), successful: true, ledger });
    return json(res, answer.status, answer.body);
  }
  return json(res, 404, { status: 404 });
};

const saved = {
  testnetUrl: config.PI_BACKEND_HORIZON_TESTNET_URL,
  platformUrl: config.PI_BACKEND_PLATFORM_BASE_URL,
  allowHttp: StellarSdk.Config.isAllowHttp(),
};

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => void handle(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.PI_BACKEND_HORIZON_TESTNET_URL = url;
  config.PI_BACKEND_PLATFORM_BASE_URL = url;
  StellarSdk.Config.setAllowHttp(true);
});

after(async () => {
  config.PI_BACKEND_HORIZON_TESTNET_URL = saved.testnetUrl;
  config.PI_BACKEND_PLATFORM_BASE_URL = saved.platformUrl;
  StellarSdk.Config.setAllowHttp(saved.allowHttp);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  payment = freshPayment();
  sequence = 41n;
  closeTime = START;
  ledger = 100;
  applied = new Map();
  posts = { transactions: 0, cancels: 0 };
  submitMode = "apply";
  cancelMode = "apply";
  held = [];
  reached = undefined;
  holdPreparation = false;
});

const pi = () => new PiNetwork("test-api-key", appWallet.secret());

const rejectsWith = async (promise: Promise<unknown>, code: string, message?: RegExp): Promise<PiPaymentError> => {
  let caught: unknown;
  await assert.rejects(promise, (err) => ((caught = err), true));
  assert.ok(caught instanceof PiPaymentError, String(caught));
  assert.equal(caught.code, code, caught.message);
  if (message) assert.match(caught.message, message);
  return caught;
};

// Resolves once the emulator holds a request open.
const heldRequest = () => new Promise<void>((resolve) => (reached = resolve));
const releaseHeld = () => held.splice(0).forEach((release) => release());

// An unknown outcome from a submitPayment whose answer goes missing, with its recovery data checked.
const unknownSubmit = async (sdk: PiNetwork, mode: Mode) => {
  submitMode = mode;
  const err = await rejectsWith(sdk.submitPayment(PAYMENT_ID), "unknown_error");
  assert.match(err.txid ?? "", /^[0-9a-f]{64}$/);
  assert.equal(err.maxTime, START + config.PI_BACKEND_HORIZON_DEFAULT_TIMEBOUNDS);
  assert.ok(err.envelopeXdr);
  submitMode = "apply";
  return err as PiPaymentError & { txid: string; maxTime: number; envelopeXdr: string };
};

describe("A2U payout against the ledger emulator", () => {
  it("submits and completes a payment, and refuses to pay it again", async () => {
    const sdk = pi();
    const txid = await sdk.submitPayment(PAYMENT_ID);
    assert.ok(applied.has(txid));
    const completed = await sdk.completePayment(PAYMENT_ID, txid);
    assert.equal(completed.status.developer_completed, true);

    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "already_completed");
    await rejectsWith(pi().submitPayment(PAYMENT_ID), "already_completed"); // read from the platform
    assert.equal(paidTimes(), 1);
    assert.equal(posts.transactions, 1);
  });

  it("refuses a second submitPayment for the same payment while the first runs", async () => {
    const sdk = pi();
    submitMode = "hold";
    const onHold = heldRequest();
    const first = sdk.submitPayment(PAYMENT_ID);
    await onHold;
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "payment_tx_present", /already running/);
    releaseHeld();
    assert.ok(applied.has(await first));
    assert.equal(posts.transactions, 1);
    assert.equal(paidTimes(), 1);
  });

  it("refuses a cancel while a submission is in flight, and a submission while a cancel is", async () => {
    const sdk = pi();
    submitMode = "hold";
    let onHold = heldRequest();
    const submit = sdk.submitPayment(PAYMENT_ID);
    await onHold;
    await rejectsWith(sdk.cancelPayment(PAYMENT_ID), "payment_tx_present", /submit .* already running/);
    releaseHeld();
    const txid = await submit;
    assert.equal(posts.cancels, 0);
    await sdk.completePayment(PAYMENT_ID, txid);

    payment = freshPayment();
    const other = pi();
    cancelMode = "hold";
    onHold = heldRequest();
    const cancel = other.cancelPayment(PAYMENT_ID);
    await onHold;
    const before = posts.transactions;
    await rejectsWith(other.submitPayment(PAYMENT_ID), "payment_tx_present", /cancel .* already running/);
    releaseHeld();
    assert.equal((await cancel).status.cancelled, true);
    assert.equal(posts.transactions, before);
  });

  it("recovers a transaction that landed without an answer by resubmitting its envelope", async () => {
    const sdk = pi();
    const lost = await unknownSubmit(sdk, "applyThenDrop");
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "payment_tx_present", /isn't known yet/);
    assert.equal(posts.transactions, 1);

    assert.equal(await sdk.resubmitPayment(PAYMENT_ID, lost.envelopeXdr), lost.txid);
    assert.equal(posts.transactions, 1); // found on chain: not sent again
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "payment_tx_present", /paid this payment/);
    await sdk.completePayment(PAYMENT_ID, lost.txid);
    assert.equal(paidTimes(), 1);
  });

  it("treats a success answer for another hash as an unknown outcome", async () => {
    const sdk = pi();
    const lost = await unknownSubmit(sdk, "otherHash");
    assert.ok(applied.has(lost.txid));
    assert.equal(await sdk.resubmitPayment(PAYMENT_ID, lost.envelopeXdr), lost.txid);
    assert.equal(paidTimes(), 1);
  });

  it("recovers a transaction that never arrived by sending the same envelope again", async () => {
    const sdk = pi();
    const lost = await unknownSubmit(sdk, "drop");
    assert.equal(applied.size, 0);

    // A new instance (a restart) recovers from the stored envelope.
    assert.equal(await pi().resubmitPayment(PAYMENT_ID, lost.envelopeXdr), lost.txid);
    assert.ok(applied.has(lost.txid));
    assert.equal(await pi().resubmitPayment(PAYMENT_ID, lost.envelopeXdr), lost.txid); // again: still one payment
    assert.equal(paidTimes(), 1);
  });

  it("cancels after the validity window when the transaction conclusively didn't pay", async () => {
    const sdk = pi();
    const lost = await unknownSubmit(sdk, "drop");
    await rejectsWith(sdk.cancelPayment(PAYMENT_ID), "payment_tx_present", /pass its envelopeXdr/);
    await rejectsWith(
      sdk.cancelPayment(PAYMENT_ID, { envelopeXdr: lost.envelopeXdr }),
      "payment_tx_present",
      /may still land/
    );
    assert.equal(posts.cancels, 0);

    closeTime = lost.maxTime + 1;
    const cancelled = await sdk.cancelPayment(PAYMENT_ID, { envelopeXdr: lost.envelopeXdr });
    assert.equal(cancelled.status.cancelled, true);
    assert.equal(paidTimes(), 0);
  });

  it("refuses to cancel after the validity window when the transaction paid", async () => {
    const lost = await unknownSubmit(pi(), "applyThenDrop");
    closeTime = lost.maxTime + 1;
    const err = await rejectsWith(
      pi().cancelPayment(PAYMENT_ID, { envelopeXdr: lost.envelopeXdr }),
      "payment_tx_present",
      /paid this payment/
    );
    assert.equal(err.txid, lost.txid);
    assert.equal(posts.cancels, 0);
    assert.equal(payment.status.cancelled, false);
  });

  it("reports an expired envelope and keeps refusing new transactions until a cancel settles it", async () => {
    const sdk = pi();
    const lost = await unknownSubmit(sdk, "drop");
    closeTime = lost.maxTime + 1;
    const err = await rejectsWith(sdk.resubmitPayment(PAYMENT_ID, lost.envelopeXdr), "envelope_expired");
    assert.equal(err.envelopeXdr, lost.envelopeXdr);
    // A lagging Horizon replica can miss a landed transaction: no new transaction on this instance's word.
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "payment_tx_present", /isn't known yet/);
    assert.equal(posts.transactions, 1);
    assert.equal((await sdk.cancelPayment(PAYMENT_ID, { envelopeXdr: lost.envelopeXdr })).status.cancelled, true);
    assert.equal(paidTimes(), 0);
  });

  it("keeps the recovery data when a node refuses the resubmitted copy while it may still land", async () => {
    const sdk = pi();
    const lost = await unknownSubmit(sdk, "drop");
    submitMode = "refuseFee";
    const err = await rejectsWith(sdk.resubmitPayment(PAYMENT_ID, lost.envelopeXdr), "tx_insufficient_fee");
    assert.equal(err.envelopeXdr, lost.envelopeXdr);
    submitMode = "apply";
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "payment_tx_present", /isn't known yet/);
    assert.equal(await sdk.resubmitPayment(PAYMENT_ID, lost.envelopeXdr), lost.txid);
    assert.equal(paidTimes(), 1);
  });

  it("doesn't send when the payment is completed while the transaction is prepared", async () => {
    const earlier = await unknownSubmit(pi(), "applyThenDrop"); // paid by another instance, outcome lost there
    const sdk = pi();
    holdPreparation = true;
    const onHold = heldRequest();
    const submit = sdk.submitPayment(PAYMENT_ID);
    await onHold;
    await sdk.completePayment(PAYMENT_ID, earlier.txid);
    releaseHeld();
    await rejectsWith(submit, "already_completed");
    assert.equal(posts.transactions, 1);
    assert.equal(paidTimes(), 1);
    await rejectsWith(sdk.cancelPayment(PAYMENT_ID, { envelopeXdr: earlier.envelopeXdr }), "already_completed");
  });

  it("reports a landed transaction the platform doesn't link to the payment", async () => {
    const lost = await unknownSubmit(pi(), "applyThenDrop");
    payment = { ...payment, status: { ...payment.status, cancelled: true } };
    const err = await rejectsWith(pi().resubmitPayment(PAYMENT_ID, lost.envelopeXdr), "landed_unlinked");
    assert.equal(err.txid, lost.txid);
  });

  it("keeps an uncertain cancel unresolved until a cancel answer shows the payment cancelled", async () => {
    const sdk = pi();
    cancelMode = "drop";
    await rejectsWith(sdk.cancelPayment(PAYMENT_ID), "unknown_error", /may have been applied/);
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "payment_tx_present", /cancelPayment .* may have been applied/);

    cancelMode = "stillOpen";
    await rejectsWith(sdk.cancelPayment(PAYMENT_ID), "unknown_error", /still open/);
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "payment_tx_present", /may have been applied/);

    cancelMode = "apply";
    assert.equal((await sdk.cancelPayment(PAYMENT_ID)).status.cancelled, true);
    await rejectsWith(sdk.submitPayment(PAYMENT_ID), "cancelled_payment");
    assert.equal(posts.transactions, 0);
  });
});
