import type { Bounds, DocumentRef } from "../types";
import type { NaturalColorReference } from "./natural-color";

export interface CloudSource {
  document: DocumentRef;
  bounds: Bounds;
  mask?: Uint8Array;
  colorReference?: NaturalColorReference;
}
