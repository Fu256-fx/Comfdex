import { test } from "node:test";
import assert from "node:assert/strict";
import {
  catalogNumber,
  numericValue,
  parseNumericDraft,
  sdpppNumber,
} from "../../src/ui/numeric-stepper";

test("FLOAT and generic steppers preserve decimals, direction, Shift and bounds", () => {
  for (const options of [
    catalogNumber(),
    catalogNumber(["FLOAT", { step: 10 }]),
  ]) {
    assert.equal(numericValue(0.2, undefined, options, 1), 0.3);
    assert.equal(numericValue(0.3, undefined, options, -1), 0.2);
    assert.equal(numericValue(0.25, undefined, options, -1, true), -0.75);
    assert.equal(numericValue(0, "-0.01", options, 1, true), 0.99);
    assert.equal(numericValue(1e-7, undefined, options, 1), 0.1000001);
    let n = -1;
    for (let i = 0; i < 10; i++) n = numericValue(n, undefined, options, 1);
    assert.equal(n, 0);
  }
  const bounds = catalogNumber(["FLOAT", { min: -0.25, max: 0.65 }]);
  assert.equal(numericValue(0.6, undefined, bounds, 1), 0.65);
  assert.equal(numericValue(0, undefined, bounds, -1, true), -0.25);
  assert.equal(numericValue(0, "2.", bounds), 0.65);
});

test("INT uses 1/10, rounds typed values, and clamps after stepping", () => {
  const options = catalogNumber(["INT", { min: -12, max: 12 }]);
  assert.equal(numericValue(0, undefined, options, 1), 1);
  assert.equal(numericValue(1, undefined, options, -1, true), -9);
  assert.equal(numericValue(1, "5", options, 1, true), 12);
  assert.equal(numericValue(1, "-4.1", options), -4);
  assert.equal(numericValue(1, "-20", options), -12);
});

test("draft editing never converts incomplete input into zero or NaN", () => {
  for (const draft of [
    "",
    "-",
    ".",
    "-.",
    " ",
    "1e-",
    "Infinity",
    "1e309",
    "0x10",
    "NaN",
  ]) {
    assert.equal(parseNumericDraft(draft), undefined);
    assert.equal(numericValue(4, draft, {}), 4);
    assert.equal(numericValue(4, draft, {}, -1), 3.9);
  }
  assert.equal(parseNumericDraft("1."), 1);
  assert.equal(parseNumericDraft("-.03"), -0.03);
  assert.equal(parseNumericDraft("1.2e3"), 1200);
  assert.equal(numericValue(4, "-2.", {}, 1), -1.9);
});

test("SDPPP distinguishes explicit integers from scaled LiteGraph steps and whole-valued floats", () => {
  const primitive = { value: 3, index: 0, outputType: "number" };
  assert.equal(sdpppNumber(primitive, "PrimitiveInt").integer, true);
  assert.equal(sdpppNumber(primitive, "PrimitiveFloat").integer, false);
  assert.equal(sdpppNumber({ ...primitive, inputType: "INT" }).integer, true);
  const widget = (options: Record<string, unknown>, outputType = "number") =>
    sdpppNumber({ value: 3, index: 0, outputType, options });
  for (const options of [
    widget({ step: 1 }),
    widget({ step: 10 }),
    widget({ precision: 2, step: 10 }, "slider"),
    widget({ type: "FLOAT", precision: 0 }),
    widget({ round: 0.01 }),
  ]) {
    assert.equal(numericValue(3, undefined, options, 1), 3.1);
    assert.equal(numericValue(3, undefined, options, -1, true), 2);
  }
  for (const options of [
    widget({}, "INT"),
    widget({ precision: 0 }),
    widget({ round: 1 }),
    widget({ type: "int" }, "slider"),
    widget({ integer: true }),
  ]) {
    assert.equal(numericValue(3, undefined, options, 1), 4);
    assert.equal(numericValue(3, undefined, options, -1, true), -7);
  }
  assert.equal(numericValue(3, undefined, widget({ max: 3 }), 1), 3);
});
