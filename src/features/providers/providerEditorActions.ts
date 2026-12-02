import type { Dispatch, RefObject, SetStateAction } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { events, Generation, type ProviderSummary } from "@/mygo";
import { normalizeSiteID, presetID } from "@/lib/presetCatalog";
import {
  type ProviderForm,
  formFromProvider,
  message,
  providerEffectiveBaseURL,
  normalizeBaseURL,
  emptyForm,
} from "./providerForm";

interface CreateProviderActionsOptions {
  willReuseStoredKey: boolean;
  editing: ProviderSummary | null;
  form: ProviderForm;
  apiKey: string;
  setError: Dispatch<SetStateAction<string>>;
  locked: boolean;
  keyChanged: boolean;
  confirmSameAccount: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setNotice: Dispatch<SetStateAction<string>>;
  clearAPIKey: boolean;
  setEditing: Dispatch<SetStateAction<ProviderSummary | null>>;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  setApiKey: Dispatch<SetStateAction<string>>;
  setClearAPIKey: Dispatch<SetStateAction<boolean>>;
  setConfirmSameAccount: Dispatch<SetStateAction<boolean>>;
  refresh: () => Promise<void>;
  discoverDisabled: boolean;
  setProviders: Dispatch<SetStateAction<ProviderSummary[]>>;
  confirmDelete: boolean;
  setConfirmDelete: Dispatch<SetStateAction<boolean>>;
  beginNew: () => void;
  manualModel: string;
  setManualModel: Dispatch<SetStateAction<string>>;
}

function createProviderActions({
  willReuseStoredKey,
  editing,
  form,
  apiKey,
  setError,
  locked,
  keyChanged,
  confirmSameAccount,
  setBusy,
  setNotice,
  clearAPIKey,
  setEditing,
  setForm,
  setApiKey,
  setClearAPIKey,
  setConfirmSameAccount,
  refresh,
  discoverDisabled,
  setProviders,
  confirmDelete,
  setConfirmDelete,
  beginNew,
  manualModel,
  setManualModel,
}: CreateProviderActionsOptions) {
  const buildPingInput = () => ({
    provider_id: willReuseStoredKey && editing ? editing.id : "",
    track: form.track,
    preset_id: form.presetID,
    site_id: form.presetID === presetID ? form.siteID : "",
    protocol: form.track === "text" ? form.protocol : "",
    base_url: form.baseURL.trim(),
    api_key: willReuseStoredKey ? "" : apiKey.trim(),
    reuse_stored_api_key: willReuseStoredKey,
  });

  const save = async () => {
    if (!form.name.trim()) {
      setError("服务商名称不能为空");
      return;
    }
    if (locked && keyChanged && !confirmSameAccount) {
      setError("修改密钥前请确认仍为同一账号");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const common = {
        name: form.name.trim(),
        track: form.track,
        preset_id: form.presetID,
        site_id: form.presetID === presetID ? form.siteID : "",
        protocol: form.track === "text" ? form.protocol : "",
        base_url: form.baseURL.trim(),
        manual_models: form.track === "text" ? form.manualModels : [],
      };
      const saved = editing
        ? await Generation.updateProvider({
            ...common,
            id: editing.id,
            api_key: willReuseStoredKey ? "" : apiKey.trim(),
            keep_api_key: willReuseStoredKey,
            clear_api_key: clearAPIKey,
            confirm_same_account: confirmSameAccount,
          })
        : await Generation.createProvider({
            ...common,
            api_key: apiKey.trim(),
          });
      setEditing(saved);
      setForm(formFromProvider(saved));
      setApiKey("");
      setClearAPIKey(false);
      setConfirmSameAccount(false);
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
      const result = await Generation.pingProviderInput(buildPingInput());
      setNotice(result.message || (result.ok ? "连接成功" : "连接失败"));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const { deleteProvider, discoverModels, addManualModel } = createProviderMaintenanceActions({
    editing,
    discoverDisabled,
    setError,
    setBusy,
    setNotice,
    setEditing,
    setProviders,
    locked,
    confirmDelete,
    setConfirmDelete,
    beginNew,
    refresh,
    manualModel,
    form,
    setForm,
    setManualModel,
  });
  return { deleteProvider, save, ping, discoverModels, addManualModel };
}

interface UseProviderSelectionOptions {
  setProviders: Dispatch<SetStateAction<ProviderSummary[]>>;
  setEditing: Dispatch<SetStateAction<ProviderSummary | null>>;
  setError: Dispatch<SetStateAction<string>>;
  open: boolean;
  opened: RefObject<boolean>;
  setConfirmDelete: Dispatch<SetStateAction<boolean>>;
  form: ProviderForm;
  editing: ProviderSummary | null;
  clearAPIKey: boolean;
  apiKey: string;
  providers: ProviderSummary[];
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  setApiKey: Dispatch<SetStateAction<string>>;
  setClearAPIKey: Dispatch<SetStateAction<boolean>>;
  setManualModel: Dispatch<SetStateAction<string>>;
  setConfirmSameAccount: Dispatch<SetStateAction<boolean>>;
  setNotice: Dispatch<SetStateAction<string>>;
}

function useProviderSelection({
  setProviders,
  setEditing,
  setError,
  open,
  opened,
  setConfirmDelete,
  form,
  editing,
  clearAPIKey,
  apiKey,
  providers,
  setForm,
  setApiKey,
  setClearAPIKey,
  setManualModel,
  setConfirmSameAccount,
  setNotice,
}: UseProviderSelectionOptions) {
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

  useEffect(() => {
    setConfirmDelete(false);
  }, [form.baseURL, form.presetID, form.siteID, form.track, editing?.id]);

  const locked = Boolean(editing?.locked_by_tasks);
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

  const providerNames = useMemo(
    () => new Set(providers.map((provider) => provider.id)),
    [providers],
  );

  const beginNew = () => {
    setEditing(null);
    setForm(emptyForm);
    setApiKey("");
    setClearAPIKey(false);
    setManualModel("");
    setConfirmSameAccount(false);
    setConfirmDelete(false);
    setError("");
    setNotice("");
  };

  const editProvider = (provider: ProviderSummary) => {
    setEditing(provider);
    setForm(formFromProvider(provider));
    setApiKey("");
    setClearAPIKey(false);
    setManualModel("");
    setConfirmSameAccount(false);
    setConfirmDelete(false);
    setError("");
    setNotice("");
  };
  return {
    willReuseStoredKey,
    locked,
    keyChanged,
    refresh,
    discoverDisabled,
    beginNew,
    editProvider,
    providerNames,
    effectiveBaseURL,
  };
}

interface UseProviderFormInput {
  open: boolean;
}

interface ProviderFormResult {
  willReuseStoredKey: boolean;
  editing: ProviderSummary | null;
  form: ProviderForm;
  apiKey: string;
  setError: Dispatch<SetStateAction<string>>;
  locked: boolean;
  keyChanged: boolean;
  confirmSameAccount: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setNotice: Dispatch<SetStateAction<string>>;
  clearAPIKey: boolean;
  setEditing: Dispatch<SetStateAction<ProviderSummary | null>>;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  setApiKey: Dispatch<SetStateAction<string>>;
  setClearAPIKey: Dispatch<SetStateAction<boolean>>;
  setConfirmSameAccount: Dispatch<SetStateAction<boolean>>;
  refresh: () => Promise<void>;
  discoverDisabled: boolean;
  setProviders: Dispatch<SetStateAction<ProviderSummary[]>>;
  confirmDelete: boolean;
  setConfirmDelete: Dispatch<SetStateAction<boolean>>;
  beginNew: () => void;
  manualModel: string;
  setManualModel: Dispatch<SetStateAction<string>>;
  providers: ProviderSummary[];
  editProvider: (provider: ProviderSummary) => void;
  providerNames: Set<string>;
  busy: boolean;
  effectiveBaseURL: string;
  error: string;
  notice: string;
}

export function useProviderForm(context: UseProviderFormInput): ProviderFormResult {
  const { open } = context;

  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [editing, setEditing] = useState<ProviderSummary | null>(null);
  const [form, setForm] = useState<ProviderForm>(emptyForm);
  const [apiKey, setApiKey] = useState("");
  const [clearAPIKey, setClearAPIKey] = useState(false);
  const [manualModel, setManualModel] = useState("");
  const [confirmSameAccount, setConfirmSameAccount] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const opened = useRef(false);

  const {
    willReuseStoredKey,
    locked,
    keyChanged,
    refresh,
    discoverDisabled,
    beginNew,
    editProvider,
    providerNames,
    effectiveBaseURL,
  } = useProviderSelection({
    setProviders,
    setEditing,
    setError,
    open,
    opened,
    setConfirmDelete,
    form,
    editing,
    clearAPIKey,
    apiKey,
    providers,
    setForm,
    setApiKey,
    setClearAPIKey,
    setManualModel,
    setConfirmSameAccount,
    setNotice,
  });
  return {
    willReuseStoredKey,
    editing,
    form,
    apiKey,
    setError,
    locked,
    keyChanged,
    confirmSameAccount,
    setBusy,
    setNotice,
    clearAPIKey,
    setEditing,
    setForm,
    setApiKey,
    setClearAPIKey,
    setConfirmSameAccount,
    refresh,
    discoverDisabled,
    setProviders,
    confirmDelete,
    setConfirmDelete,
    beginNew,
    manualModel,
    setManualModel,
    providers,
    editProvider,
    providerNames,
    busy,
    effectiveBaseURL,
    error,
    notice,
  };
}

interface CreateProviderEditorActionsInput {
  willReuseStoredKey: boolean;
  editing: ProviderSummary | null;
  form: ProviderForm;
  apiKey: string;
  setError: Dispatch<SetStateAction<string>>;
  locked: boolean;
  keyChanged: boolean;
  confirmSameAccount: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setNotice: Dispatch<SetStateAction<string>>;
  clearAPIKey: boolean;
  setEditing: Dispatch<SetStateAction<ProviderSummary | null>>;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  setApiKey: Dispatch<SetStateAction<string>>;
  setClearAPIKey: Dispatch<SetStateAction<boolean>>;
  setConfirmSameAccount: Dispatch<SetStateAction<boolean>>;
  refresh: () => Promise<void>;
  discoverDisabled: boolean;
  setProviders: Dispatch<SetStateAction<ProviderSummary[]>>;
  confirmDelete: boolean;
  setConfirmDelete: Dispatch<SetStateAction<boolean>>;
  beginNew: () => void;
  manualModel: string;
  setManualModel: Dispatch<SetStateAction<string>>;
}

export function createProviderEditorActions(context: CreateProviderEditorActionsInput): {
  deleteProvider: () => Promise<void>;
  save: () => Promise<void>;
  ping: () => Promise<void>;
  discoverModels: () => Promise<void>;
  addManualModel: () => void;
} {
  const { deleteProvider, save, ping, discoverModels, addManualModel } =
    createProviderActions(context);
  return { deleteProvider, save, ping, discoverModels, addManualModel };
}

interface CreateProviderMaintenanceActionsOptions {
  editing: ProviderSummary | null;
  discoverDisabled: boolean;
  setError: Dispatch<SetStateAction<string>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setNotice: Dispatch<SetStateAction<string>>;
  setEditing: Dispatch<SetStateAction<ProviderSummary | null>>;
  setProviders: Dispatch<SetStateAction<ProviderSummary[]>>;
  locked: boolean;
  confirmDelete: boolean;
  setConfirmDelete: Dispatch<SetStateAction<boolean>>;
  beginNew: () => void;
  refresh: () => Promise<void>;
  manualModel: string;
  form: ProviderForm;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  setManualModel: Dispatch<SetStateAction<string>>;
}

function createProviderMaintenanceActions({
  editing,
  discoverDisabled,
  setError,
  setBusy,
  setNotice,
  setEditing,
  setProviders,
  locked,
  confirmDelete,
  setConfirmDelete,
  beginNew,
  refresh,
  manualModel,
  form,
  setForm,
  setManualModel,
}: CreateProviderMaintenanceActionsOptions) {
  const discoverModels = async () => {
    if (!editing || discoverDisabled) {
      setError("先保存连接配置后再拉取模型");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await Generation.discoverProviderModels(editing.id);
      const latest = await Generation.getProviderSummary(editing.id);
      setEditing(latest);
      setProviders((values) => values.map((value) => (value.id === latest.id ? latest : value)));
      setNotice(result.notice || `已发现 ${result.discovered_models.length} 个模型`);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const deleteProvider = async () => {
    if (!editing || locked) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await Generation.deleteProvider(editing.id);
      beginNew();
      await refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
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
  return { deleteProvider, discoverModels, addManualModel };
}
