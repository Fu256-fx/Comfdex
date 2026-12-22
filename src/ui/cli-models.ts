import { agyModels } from "../core/agy";
import { useEffect, useState } from "react";
import { CLI_ENGINES, CLI_LABELS, cliServiceId, cliDefault, validCliModel } from "../core/cli-config";
import { readableError } from "../core/errors";
import type { ApiModel } from "../services/api-center";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import type { AppConfig, CliBridgeConfig, CliEngineId } from "../types";

type Catalog = { models: ApiModel[]; error?: string; loading?: boolean };
const entries = new Map<string, Catalog>();
const listeners = new Set<() => void>();
const empty: Catalog = {models:[]};
const key = (config: AppConfig, engine: CliEngineId) =>
  JSON.stringify([engine,config.networkProxy,config.cliBridge?.commands?.[engine]]);
const changed = () => listeners.forEach(fn => fn());

function load(config: AppConfig, engine: CliEngineId) {
  if (!config.cliBridge?.enabled || !config.networkProxy || config.networkProxy === "invalid" || !isPhotoshopHost()) return;
  const id = key(config,engine);
  const cached = entries.get(id) ?? empty;
  if (cached.loading) return;
  entries.set(id, {...cached, loading:true, error:undefined});
  changed();
  void requestHost<{models:ApiModel[]}>("api.models", {id:cliServiceId(engine)}, 55000)
    .then(({models}) => {
      if (!Array.isArray(models) || !models.length || models.some(m => !validCliModel(m.id) ||
          typeof m.label !== "string" || !Array.isArray(m.capabilities))) throw Error("未获取到模型");
      entries.set(id, {models:engine === "agy" ? agyModels(models) : models});
    })
    .catch(error => entries.set(id, {models:cached.models, error:readableError(error)}))
    .finally(changed);
}

// Settings and the composer share discoveries, including pending requests. No CLI credentials are read.
export function useCliCatalog(config: AppConfig, active: boolean, engine: CliEngineId) {
  const [,update] = useState(0);
  const id = key(config,engine);
  useEffect(() => {
    const listener = () => update(n => n+1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  // Browsing settings and chat must never launch a helper or trigger OAuth.
  // Only an explicit refresh requests a live catalog.
  const current = entries.get(id) ?? empty;
  return {...current, refresh:() => { if (active) load(config,engine); }};
}

export function cliModels(config: CliBridgeConfig, engine: CliEngineId, catalog: ApiModel[]) {
  const saved = config.savedModels?.[engine];
  const available = saved?.length ? saved.map(m => engine === "agy" ? catalog.find(c=>c.id===m.id) ?? m : m) : catalog;
  const model = cliDefault(config,engine);
  if (!model) return available;
  const known = available.find(m => m.id === model) ?? catalog.find(m => m.id === model);
  const preferred: ApiModel = known ?? {id:model,label:model,capabilities:["chat","vision"]};
  return [preferred,...available.filter(m => m.id !== model)];
}

export function useCliServices(config: AppConfig, active: boolean, modelKey: string) {
  const cli = config.cliBridge;
  // Opening an ordinary conversation must not start unrelated CLI accounts.
  const requested = (engine: CliEngineId) => active && (modelKey
    ? modelKey === cliServiceId(engine) || modelKey.startsWith(cliServiceId(engine) + ":")
    : cli?.engine === engine);
  const codex = useCliCatalog(config,requested("codex"),"codex");
  const agy = useCliCatalog(config,requested("agy"),"agy");
  const claude = useCliCatalog(config,requested("claude"),"claude");
  const catalogs = {codex,agy,claude};
  const entries = !cli?.enabled ? [] : CLI_ENGINES.flatMap(engine =>
    cliModels(cli,engine,catalogs[engine].models).map(model => ({
      service:{id:cliServiceId(engine), name:CLI_LABELS[engine]}, model,
    })));
  return {entries,catalogs};
}
