import type { ApiModel } from "../services/api-center";
import type { ChatThinkingLevel } from "./prompt-chat";

export const AGY_LEVELS = ["low","medium","high","xhigh"] as const;
export type AgyLevel = typeof AGY_LEVELS[number];
const tier = /^(.+)-(low|medium|high|xhigh)$/;

export function agyBase(id:string) { return tier.exec(id)?.[1] ?? id; }
export function agyTier(id:string) { return tier.exec(id)?.[2] as AgyLevel | undefined; }

// Group only real advertised variants. Never invent an unsupported level.
export function agyModels(rows:ApiModel[]):ApiModel[] {
  const groups = new Map<string,ApiModel>();
  for (const row of rows) {
    const id = agyBase(row.id);
    const level = agyTier(row.id);
    const existing = groups.get(id);
    const levels = AGY_LEVELS.filter(value => value === level ||
      existing?.agyLevels?.includes(value) ||
      (Array.isArray(row.agyLevels) && row.agyLevels.includes(value)));
    const label = row.label === row.id ? id : row.label.replace(/\s*\((low|medium|high|xhigh)\)$/i,"");
    groups.set(id,{id,label:existing?.label ?? label,capabilities:row.capabilities,
      ...(levels.length ? {agyLevels:levels} : {})});
  }
  return [...groups.values()];
}

export function agyChoice(model:ApiModel, requested?:ChatThinkingLevel) {
  const levels = model.agyLevels;
  if (!levels?.length) return {id:model.id,level:undefined};
  const level = levels.find(l=>l===requested) ?? levels.find(l=>l==="high") ?? levels[levels.length-1];
  return {id:model.id+"-"+level,level};
}
