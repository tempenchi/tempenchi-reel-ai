import type { JsonValue } from "./edit-plan-v2.js";

type Parameters = Record<string, JsonValue>;
export interface ResolvedEffectStyle {
  styles: Record<string, string>;
  defaults: Record<string, string>;
}
type EffectDefinition = (parameters: Parameters) => ResolvedEffectStyle;

function numericFilter(
  name: string,
  parameter: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
  unit = "",
): EffectDefinition {
  return (parameters) => {
    for (const key of Object.keys(parameters)) {
      if (key !== parameter) throw new Error(`未対応の設定キーです: ${key}`);
    }
    const raw = parameters[parameter] ?? defaultValue;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < minimum || raw > maximum) {
      throw new Error(`${parameter}は${minimum}〜${maximum}${unit}の数値で指定してください`);
    }
    const value = Object.is(raw, -0) ? 0 : raw;
    return {
      styles: { filter: `${name}(${value}${unit})` },
      defaults: { filter: "none" },
    };
  };
}

const cssColorKeywords = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen transparent currentcolor`.split(
    " ",
  ),
);

function cssNumberInRange(value: string, minimum: number, maximum: number): boolean {
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(value)) return false;
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum && number <= maximum;
}

function isCssColor(value: string): boolean {
  const color = value.trim();
  if (/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) return true;
  if (cssColorKeywords.has(color.toLowerCase())) return true;
  const match = /^(rgba?|hsla?)\((.*)\)$/i.exec(color);
  if (!match) return false;
  const functionName = match[1]!.toLowerCase();
  const parts = match[2]!.split(",").map((part) => part.trim());
  const hasAlpha = functionName.endsWith("a");
  if (parts.length !== (hasAlpha ? 4 : 3)) return false;
  const alphaIsValid = (part: string) =>
    part.endsWith("%") ? cssNumberInRange(part.slice(0, -1), 0, 100) : cssNumberInRange(part, 0, 1);

  if (functionName.startsWith("rgb")) {
    const channels = parts.slice(0, 3);
    const percentages = channels.map((part) => part.endsWith("%"));
    return (
      percentages.every((percentage) => percentage === percentages[0]) &&
      channels.every((part) =>
        percentages[0]
          ? cssNumberInRange(part.slice(0, -1), 0, 100)
          : cssNumberInRange(part, 0, 255),
      ) &&
      (!hasAlpha || alphaIsValid(parts[3]!))
    );
  }

  const hue = parts[0]!.replace(/deg$/i, "");
  return (
    cssNumberInRange(hue, 0, 360) &&
    parts[1]!.endsWith("%") &&
    cssNumberInRange(parts[1]!.slice(0, -1), 0, 100) &&
    parts[2]!.endsWith("%") &&
    cssNumberInRange(parts[2]!.slice(0, -1), 0, 100) &&
    (!hasAlpha || alphaIsValid(parts[3]!))
  );
}

const effectDefinitions: Readonly<Record<string, EffectDefinition>> = {
  blur: numericFilter("blur", "radius", 0, 0, 100, "px"),
  brightness: numericFilter("brightness", "amount", 1, 0, 4),
  contrast: numericFilter("contrast", "amount", 1, 0, 4),
  saturate: numericFilter("saturate", "amount", 1, 0, 4),
  grayscale: numericFilter("grayscale", "amount", 0, 0, 1),
  sepia: numericFilter("sepia", "amount", 0, 0, 1),
  "hue-rotate": numericFilter("hue-rotate", "amount", 0, -360, 360, "deg"),
  invert: numericFilter("invert", "amount", 0, 0, 1),
  opacity: numericFilter("opacity", "amount", 1, 0, 1),
  "drop-shadow": (parameters) => {
    for (const key of Object.keys(parameters)) {
      if (!["offsetX", "offsetY", "blur", "color"].includes(key))
        throw new Error(`未対応の設定キーです: ${key}`);
    }
    const offsetX = parameters.offsetX ?? 0;
    const offsetY = parameters.offsetY ?? 0;
    const blur = parameters.blur ?? 0;
    const color = parameters.color ?? "black";
    for (const [name, value] of [
      ["offsetX", offsetX],
      ["offsetY", offsetY],
    ] as const) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < -1000 || value > 1000)
        throw new Error(`${name}は-1000〜1000pxの数値で指定してください`);
    }
    if (typeof blur !== "number" || !Number.isFinite(blur) || blur < 0 || blur > 1000)
      throw new Error("blurは0〜1000pxの数値で指定してください");
    if (typeof color !== "string" || !isCssColor(color)) {
      throw new Error("colorはCSS色（色名、16進数、rgb()/hsl()）で指定してください");
    }
    return {
      styles: {
        filter: `drop-shadow(${offsetX}px ${offsetY}px ${blur}px ${color.trim()})`,
      },
      defaults: { filter: "none" },
    };
  },
};

/** Names exposed by the inspector and validated by the renderer share one registry. */
export const supportedEffectTypes = Object.freeze(Object.keys(effectDefinitions));

/** Effect renderers return CSS declarations so new built-ins can add properties later. */
export function resolveEffectStyle(
  effectType: string,
  parameters: Parameters,
): ResolvedEffectStyle {
  if (!Object.prototype.hasOwnProperty.call(effectDefinitions, effectType)) {
    throw new Error(`未対応のエフェクトです: ${effectType}`);
  }
  const definition = effectDefinitions[effectType]!;
  return definition(parameters);
}
