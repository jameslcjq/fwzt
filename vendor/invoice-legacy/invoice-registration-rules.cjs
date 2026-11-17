// Generated from app/src/shared/invoiceRegistration.ts; do not edit.
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// app/src/shared/invoiceRegistration.ts
var invoiceRegistration_exports = {};
__export(invoiceRegistration_exports, {
  defaultInvoiceSubjectSummary: () => defaultInvoiceSubjectSummary,
  registrationDuplicateKey: () => registrationDuplicateKey,
  registrationFields: () => registrationFields,
  shouldReplaceInvoiceSubjectSummary: () => shouldReplaceInvoiceSubjectSummary,
  validateRegistration: () => validateRegistration
});
module.exports = __toCommonJS(invoiceRegistration_exports);

// app/src/shared/invoiceDate.ts
var EARLIEST_YEAR = 2e3;
function pad(value) {
  return String(value).padStart(2, "0");
}
function fromExcelSerial(serial) {
  if (!Number.isFinite(serial) || serial <= 0 || serial > 2958465) return void 0;
  const date = new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 864e5);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
function pickParts(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return { year: value.getFullYear(), month: value.getMonth() + 1, day: value.getDate() };
  }
  if (typeof value === "number") {
    if (value >= 19000101 && value <= 99991231) {
      const text = String(Math.trunc(value));
      return { year: Number(text.slice(0, 4)), month: Number(text.slice(4, 6)), day: Number(text.slice(6, 8)) };
    }
    return fromExcelSerial(value);
  }
  const raw = String(value ?? "").trim();
  if (!raw) return void 0;
  const digitsOnly = raw.replace(/\D/g, "");
  if (/^\d{8}$/.test(raw)) {
    return { year: Number(raw.slice(0, 4)), month: Number(raw.slice(4, 6)), day: Number(raw.slice(6, 8)) };
  }
  const separated = raw.match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/);
  if (separated) {
    return { year: Number(separated[1]), month: Number(separated[2]), day: Number(separated[3]) };
  }
  if (/^\d{1,5}$/.test(digitsOnly) && digitsOnly === raw) {
    return fromExcelSerial(Number(raw));
  }
  return void 0;
}
function isRealDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}
function parseInvoiceDate(value, today = /* @__PURE__ */ new Date()) {
  if (value === null || value === void 0 || String(value).trim() === "") {
    return { ok: false, reason: "empty", message: "\u8BF7\u586B\u5199\u5F00\u7968\u65E5\u671F\uFF088 \u4F4D\u6570\u5B57\uFF0C\u5982 20260915\uFF09" };
  }
  const parts = pickParts(value);
  if (!parts) {
    return { ok: false, reason: "unrecognized", message: "\u5F00\u7968\u65E5\u671F\u8BA4\u4E0D\u51FA\u6765\uFF0C\u8BF7\u586B 8 \u4F4D\u6570\u5B57\uFF0C\u5982 20260915" };
  }
  if (!isRealDate(parts.year, parts.month, parts.day)) {
    return { ok: false, reason: "invalid-calendar", message: `\u5F00\u7968\u65E5\u671F ${String(value).trim()} \u4E0D\u662F\u4E00\u4E2A\u771F\u5B9E\u5B58\u5728\u7684\u65E5\u671F` };
  }
  if (parts.year < EARLIEST_YEAR) {
    return { ok: false, reason: "too-old", message: `\u5F00\u7968\u65E5\u671F ${parts.year} \u5E74\u8FC7\u65E9\uFF0C\u8BF7\u786E\u8BA4\u662F\u5426\u6572\u9519\u5E74\u4EFD` };
  }
  const normalized = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
  const todayText = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  if (normalized > todayText) {
    return { ok: false, reason: "future", message: `\u5F00\u7968\u65E5\u671F ${normalized} \u665A\u4E8E\u4ECA\u5929\uFF0C\u8BF7\u786E\u8BA4\u662F\u5426\u6572\u9519` };
  }
  return { ok: true, value: normalized };
}

// app/src/shared/invoiceSubjectSummary.ts
function defaultInvoiceSubjectSummary(subjectName) {
  const name = String(subjectName || "").trim();
  return name ? `\u652F\u4ED8${name}` : "";
}
function shouldReplaceInvoiceSubjectSummary(currentSummary, previousSubject, nextSubject, previousConfiguredSummary = "") {
  const current = String(currentSummary || "").trim();
  if (!current) return true;
  if (!previousSubject || previousSubject === nextSubject) return false;
  return current === String(previousConfiguredSummary || "").trim() || current === defaultInvoiceSubjectSummary(previousSubject);
}

// app/src/shared/invoiceRegistration.ts
var registrationFields = ["payee_type", "payee_name", "payee_bank", "payee_account", "reimburser_name", "pay_amount", "summary", "notes"];
function validateRegistration(values) {
  const result = { ...values };
  if (!["vendor", "advance"].includes(String(result.payee_type))) throw Error("\u8BF7\u9009\u62E9\u76F4\u63A5\u652F\u4ED8\u6216\u4E2A\u4EBA\u57AB\u4ED8");
  for (const field of registrationFields) if (field !== "pay_amount" && result[field] != null && (typeof result[field] !== "string" || String(result[field]).length > 4e3)) throw Error(`\u767B\u8BB0\u5B57\u6BB5\u683C\u5F0F\u65E0\u6548\uFF1A${field}`);
  for (const [field, label] of [["payee_name", "\u6536\u6B3E\u4EBA"], ["account_subject", "\u8BB0\u8D26\u79D1\u76EE"], ["summary", "\u6458\u8981"]]) if (typeof result[field] !== "string" || !String(result[field]).trim()) throw Error(`\u8BF7\u586B\u5199${label}`);
  const amount = result.pay_amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > 1e12 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-4) throw Error("\u652F\u4ED8\u91D1\u989D\u987B\u5927\u4E8E\u96F6\u4E14\u6700\u591A\u4E24\u4F4D\u5C0F\u6570");
  const date = parseInvoiceDate(result.issue_date);
  if (!date.ok) throw Error(date.message);
  result.issue_date = date.value;
  if (result.payee_type === "advance") {
    if (typeof result.reimburser_name !== "string" || !result.reimburser_name.trim()) throw Error("\u8BF7\u586B\u5199\u57AB\u4ED8\u4EBA");
    if (String(result.payee_name).trim() !== result.reimburser_name.trim()) throw Error("\u4E2A\u4EBA\u57AB\u4ED8\u7684\u5B9E\u9645\u6536\u6B3E\u4EBA\u987B\u4E0E\u57AB\u4ED8\u4EBA\u4E00\u81F4");
  } else if (result.reimburser_name) throw Error("\u76F4\u63A5\u652F\u4ED8\u4E0D\u80FD\u4FDD\u7559\u57AB\u4ED8\u4EBA");
  return result;
}
function registrationDuplicateKey(values) {
  const date = parseInvoiceDate(values.issue_date);
  return date.ok && typeof values.pay_amount === "number" && values.payee_name ? JSON.stringify([String(values.payee_name).trim(), date.value, Math.round(values.pay_amount * 100)]) : "";
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  defaultInvoiceSubjectSummary,
  registrationDuplicateKey,
  registrationFields,
  shouldReplaceInvoiceSubjectSummary,
  validateRegistration
});
