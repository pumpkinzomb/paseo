import { createElement } from "react";
const Stub = () => null;

export default Stub;
export const Circle = Stub;
export const Defs = Stub;
export const G = Stub;
export const Line = Stub;
export const LinearGradient = Stub;
export const Path = Stub;
export const Rect = Stub;
export const Stop = Stub;
export const SvgCss = Stub;
export const SvgCssUri = Stub;
export const SvgFromXml = Stub;
export const SvgUri = Stub;
export function SvgXml({ xml, width, height }: { xml: string; width?: number; height?: number }) {
  return xml.includes("<svg") ? createElement("svg", { width, height }) : null;
}
export const Use = Stub;
