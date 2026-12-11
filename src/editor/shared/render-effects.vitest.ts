import { expect, it } from "vite-plus/test";
import { resolveEffectStyle } from "./render-effects";

it("resolves supported CSS filter effects into safe style declarations", () => {
  expect(resolveEffectStyle("blur", { radius: 4 })).toEqual({
    styles: { filter: "blur(4px)" },
    defaults: { filter: "none" },
  });
  expect(resolveEffectStyle("brightness", { amount: 1.25 })).toMatchObject({
    styles: { filter: "brightness(1.25)" },
  });
  expect(resolveEffectStyle("hue-rotate", { amount: -30 })).toMatchObject({
    styles: { filter: "hue-rotate(-30deg)" },
  });
  expect(
    resolveEffectStyle("drop-shadow", {
      offsetX: 2,
      offsetY: -3,
      blur: 4,
      color: "#abc",
    }),
  ).toEqual({
    styles: { filter: "drop-shadow(2px -3px 4px #abc)" },
    defaults: { filter: "none" },
  });
});

it("uses neutral CSS values when an effect has no parameter override", () => {
  expect(resolveEffectStyle("blur", {}).styles).toEqual({ filter: "blur(0px)" });
  expect(resolveEffectStyle("brightness", {}).styles).toEqual({ filter: "brightness(1)" });
  expect(resolveEffectStyle("grayscale", {}).styles).toEqual({ filter: "grayscale(0)" });
});

it("rejects unknown effects, extra parameters, wrong types, and out-of-range values", () => {
  expect(() => resolveEffectStyle("not-registered", {})).toThrow(/未対応/);
  for (const effectType of ["constructor", "__proto__", "toString"]) {
    expect(() => resolveEffectStyle(effectType, { filter: "url(javascript:alert(1))" })).toThrow(
      /未対応/,
    );
  }
  expect(() => resolveEffectStyle("blur", { radius: 4, color: "red" })).toThrow(/color/);
  expect(() => resolveEffectStyle("blur", { radius: "4px" })).toThrow(/radius/);
  expect(() => resolveEffectStyle("blur", { radius: -1 })).toThrow(/radius/);
  expect(() => resolveEffectStyle("grayscale", { amount: 1.1 })).toThrow(/amount/);
  expect(() => resolveEffectStyle("drop-shadow", { color: "red);display:none" })).toThrow(/CSS色/);
  expect(() => resolveEffectStyle("drop-shadow", { color: "notacolor" })).toThrow(/CSS色/);
  expect(() => resolveEffectStyle("drop-shadow", { color: "rgb(300, 0, 0)" })).toThrow(/CSS色/);
  expect(() => resolveEffectStyle("drop-shadow", { blur: -1 })).toThrow(/blur/);
});
