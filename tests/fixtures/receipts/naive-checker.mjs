// SPDX-License-Identifier: Apache-2.0
// Control: the checker Taku has today, in effect. It reads the label the capability's own run wrote
// and believes it. tests/receipts.test.mjs must go RED when it is swapped in (RECEIPT_CHECKER=...).
export const verifyReceipt = receipt => ({ok: receipt?.verdict === 'pass', reasons: []});
