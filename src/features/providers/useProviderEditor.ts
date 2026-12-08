import { useEffect, useRef, useState } from "react";
import { events, Generation, type ProviderSummary } from "@/mygo";
import { defaultTextProtocol, normalizeSiteID, presetID } from "@/lib/presetCatalog";
import {
  type ProviderForm,
  formFromProvider,
  message,
  providerEffectiveBaseURL,
  providerFormsEqual,
  normalizeBaseURL,
  emptyForm,
} from "./providerForm";

function useProviderDraft(editing: ProviderSummary | null) {
  const [form, setForm] = useState<ProviderForm>(emptyForm);
  const [baseline, setBaseline] = useState<ProviderForm>(emptyForm);
  const [apiKey, setApiKey] = useState("");
  const [clearAPIKey, setClearAPIKey] = useState(false);
  const [manualModel, setManualModel] = useState("");
  const [confirmSameAccount, setConfirmSameAccount] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setConfirmDelete(false);
  }, [form.baseURL, form.presetID, form.siteID, form.track, editing?.id]);

  const locked = Boolean(editing?.locked_by_tasks);
  const dirty =
    !providerFormsEqual(form, baseline) ||
    Boolean(apiKey.trim()) ||
    clearAPIKey ||
    Boolean(manualModel.trim());
  const willReuseStoredKey = Boolean(editing?.has_api_key) && !clearAPIKey && apiKey.trim() === "";
  const effectiveBaseURL = providerEffectiveBaseURL(form);
  const connectionDirty =
    !editing ||
    form.track !== editing.track ||
    form.presetID !== editing.preset_id ||
    form.siteID !== normalizeSiteID(editing.site_id) ||
    form.protocol !== editing.protocol ||
    normalizeBaseURL(form.baseURL) !== normalizeBaseURL(editing.base_url);
  const keyChanged = Boolean(editing) && (apiKey.trim() !== "" || clearAPIKey);
  const discoverDisabled = !editing || form.track !== "text" || connectionDirty;

  const clearCredentials = () => {
    setApiKey("");
    setClearAPIKey(false);
    setConfirmSameAccount(false);
  };

  const load = (provider: ProviderSummary | null) => {
    const next = provider ? formFromProvider(provider) : emptyForm;
    setForm(next);
    setBaseline(next);
    clearCredentials();
    setManualModel("");
    setConfirmDelete(false);
  };

  const markSaved = (provider: ProviderSummary) => {
    const next = formFromProvider(provider);
    setForm(next);
    setBaseline(next);
    clearCredentials();
    setManualModel("");
    setConfirmDelete(false);
  };

  const addManualModel = () => {
    const value = manualModel.trim();
    if (!value || form.manualModels.includes(value)) return;
    setForm({
      ...form,
      manualModels: [...form.manualModels, value],
    });
    setManualModel("");
  };
  return {
    form,
    setForm,
    apiKey,
    setApiKey,
    clearAPIKey,
    setClearAPIKey,
    confirmSameAccount,
    setConfirmSameAccount,
    confirmDelete,
    setConfirmDelete,
    manualModel,
    setManualModel,
    addManualModel,
    locked,
    dirty,
    keyChanged,
    willReuseStoredKey,
    effectiveBaseURL,
    discoverDisabled,
    load,
    reloadSaved: () => load(editing),
    markSaved,
    clearCredentials,
  };
}

function useProviderCatalog(open: boolean, setError: (message: string) => void) {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [editing, setEditing] = useState<ProviderSummary | null>(null);
  const opened = useRef(false);

  const refresh = async () => {
    try {
      const values = await Generation.listProviders();
      setProviders(values);
      setEditing((current) =>
        current ? (values.find((value) => value.id === current.id) ?? current) : current,
      );
    } catch (cause) {
      setError(message(cause));
    }
  };

  useEffect(() => {
    if (open && !opened.current) {
      opened.current = true;
      void refresh();
    }
    if (!open) opened.current = false;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const unsubscribe = events.resourceChanged.on((change) => {
      if (change.resource === "provider") {
        void refresh();
      }
    });
    const focus = () => {
      void refresh();
    };
    window.addEventListener("focus", focus);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", focus);
    };
  }, [open]);

  const updateSummary = (latest: ProviderSummary) => {
    setEditing(latest);
    setProviders((values) => values.map((value) => (value.id === latest.id ? latest : value)));
  };

  return { providers, editing, setEditing, refresh, updateSummary };
}

function providerConnectionInput(form: ProviderForm) {
  const isPreset = form.presetID === presetID;
  let protocol = "";
  if (form.track === "text") {
    protocol = isPreset ? defaultTextProtocol : form.protocol;
  }
  return {
    track: form.track,
    preset_id: form.presetID,
    site_id: isPreset ? form.siteID : "",
    protocol,
    base_url: isPreset ? "" : form.baseURL.trim(),
  };
}

function writeProvider(
  editing: ProviderSummary | null,
  draft: Pick<
    ReturnType<typeof useProviderDraft>,
    "form" | "willReuseStoredKey" | "clearAPIKey" | "confirmSameAccount" | "apiKey"
  >,
) {
  const { form, willReuseStoredKey, clearAPIKey, confirmSameAccount, apiKey } = draft;
  const common = {
    name: form.name.trim(),
    ...providerConnectionInput(form),
    manual_models: form.track === "text" ? form.manualModels : [],
  };
  return editing
    ? Generation.updateProvider({
        ...common,
        id: editing.id,
        api_key: willReuseStoredKey ? "" : apiKey.trim(),
        keep_api_key: willReuseStoredKey,
        clear_api_key: clearAPIKey,
        confirm_same_account: confirmSameAccount,
      })
    : Generation.createProvider({
        ...common,
        api_key: apiKey.trim(),
      });
}

interface ProviderEditor extends Omit<
  ReturnType<typeof useProviderDraft>,
  "load" | "markSaved" | "clearCredentials"
> {
  providers: ProviderSummary[];
  editing: ProviderSummary | null;
  busy: boolean;
  error: string;
  notice: string;
  beginNew: () => void;
  editProvider: (provider: ProviderSummary) => void;
  save: () => Promise<void>;
  ping: () => Promise<void>;
  discoverModels: () => Promise<void>;
  deleteProvider: () => Promise<void>;
}

export function useProviderEditor(open: boolean): ProviderEditor {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const { providers, editing, setEditing, refresh, updateSummary } = useProviderCatalog(
    open,
    setError,
  );
  const { load, ...draft } = useProviderDraft(editing);
  const { form, locked, keyChanged, confirmSameAccount } = draft;

  const selectProvider = (provider: ProviderSummary | null) => {
    setEditing(provider);
    load(provider);
    setError("");
    setNotice("");
  };

  const save = async () => {
    if (!form.name.trim()) {
      setError("请填写服务商名称");
      return;
    }
    if (locked && keyChanged && !confirmSameAccount) {
      setError("更换 API Key 前请确认仍属于同一账号");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await writeProvider(editing, draft);
      setEditing(saved);
      draft.markSaved(saved);
      setNotice("服务商已保存");
      await refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const ping = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await Generation.pingProviderInput({
        ...providerConnectionInput(form),
        provider_id: draft.willReuseStoredKey && editing ? editing.id : "",
        api_key: draft.willReuseStoredKey ? "" : draft.apiKey.trim(),
        reuse_stored_api_key: draft.willReuseStoredKey,
      });
      setNotice(result.message || (result.ok ? "连接成功" : "连接失败"));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const discoverModels = async () => {
    if (!editing || draft.discoverDisabled) {
      setError("请先保存连接配置后再拉取模型");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await Generation.discoverProviderModels(editing.id);
      const latest = await Generation.getProviderSummary(editing.id);
      updateSummary(latest);
      setNotice(result.notice || `已拉取 ${result.discovered_models.length} 个模型`);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const deleteProvider = async () => {
    if (!editing || locked) return;
    if (!draft.confirmDelete) {
      draft.setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await Generation.deleteProvider(editing.id);
      selectProvider(null);
      await refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  return {
    ...draft,
    providers,
    editing,
    busy,
    error,
    notice,
    beginNew: () => selectProvider(null),
    editProvider: selectProvider,
    save,
    ping,
    discoverModels,
    deleteProvider,
  };
}
