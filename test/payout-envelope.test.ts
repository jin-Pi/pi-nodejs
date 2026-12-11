import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { parseEnvelope } from "../src/payout.js";
import { PiPaymentError } from "../src/PiPaymentError.js";
import type { PaymentDTO } from "../src/types/index.js";

// The check resubmitPayment and cancelPayment run on a recovery envelope before using it: only a transaction this app
// wallet signed to pay exactly this payment passes; everything else is envelope_mismatch.

const wallet = StellarSdk.Keypair.random();
const user = StellarSdk.Keypair.random();
const payment = {
  identifier: "payout-1",
  amount: 1.5,
  from_address: wallet.publicKey(),
  to_address: user.publicKey(),
  network: "Pi Testnet",
} as PaymentDTO;

type Change = {
  source?: StellarSdk.Keypair;
  signer?: StellarSdk.Keypair | null;
  memo?: StellarSdk.Memo;
  destination?: string;
  amount?: string;
  asset?: StellarSdk.Asset;
  extraOperation?: boolean;
  maxTime?: number;
  network?: string;
};

const envelope = (change: Change = {}) => {
  const source = change.source ?? wallet;
  const payOp = StellarSdk.Operation.payment({
    destination: change.destination ?? user.publicKey(),
    asset: change.asset ?? StellarSdk.Asset.native(),
    amount: change.amount ?? "1.5",
  });
  const builder = new StellarSdk.TransactionBuilder(new StellarSdk.Account(source.publicKey(), "41"), {
    fee: "100000",
    networkPassphrase: change.network ?? "Pi Testnet",
    timebounds: { minTime: 0, maxTime: change.maxTime ?? 1_900_000_000 },
  })
    .addOperation(payOp)
    .addMemo(change.memo ?? StellarSdk.Memo.text("payout-1"));
  if (change.extraOperation) builder.addOperation(payOp);
  const tx = builder.build();
  const signer = change.signer === undefined ? source : change.signer;
  if (signer) tx.sign(signer);
  return tx.toEnvelope().toXDR("base64");
};

const other = StellarSdk.Keypair.random();
const cases: [string, unknown][] = [
  ["not a string", 42],
  ["empty", ""],
  ["not XDR", "not-an-envelope"],
  ["another source account", envelope({ source: other })],
  ["unsigned", envelope({ signer: null })],
  ["signed by another key", envelope({ signer: other })],
  ["another payment's memo", envelope({ memo: StellarSdk.Memo.text("payout-2") })],
  ["a hash memo", envelope({ memo: StellarSdk.Memo.hash("00".repeat(32)) })],
  ["another destination", envelope({ destination: other.publicKey() })],
  ["another amount", envelope({ amount: "1.5000001" })],
  ["a non-native asset", envelope({ asset: new StellarSdk.Asset("USD", other.publicKey()) })],
  ["two operations", envelope({ extraOperation: true })],
  ["no maxTime", envelope({ maxTime: 0 })],
  ["signed for another network", envelope({ network: "Pi Network" })],
];

describe("recovery envelope check", () => {
  it("accepts a transaction this wallet signed for this payment, with its txid and maxTime", () => {
    const xdr = envelope();
    const { signed } = parseEnvelope(xdr, payment, wallet);
    assert.match(signed.txid, /^[0-9a-f]{64}$/);
    assert.equal(signed.maxTime, 1_900_000_000);
    assert.equal(signed.envelopeXdr, xdr);
  });

  for (const [name, value] of cases) {
    it(`refuses ${name} as envelope_mismatch`, () => {
      assert.throws(
        () => parseEnvelope(value, payment, wallet),
        (err) => err instanceof PiPaymentError && err.code === "envelope_mismatch"
      );
    });
  }
});
