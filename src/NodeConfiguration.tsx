import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "./components/ui/icons";
import { Assets, Generation, MediaFiles, Nodes, Projects, events, type Asset, type NodeDraft, type ModelCapabilities } from "./mygo";

export function NodeConfiguration({ nodeID, projectID, enqueue, close }: {
 nodeID: string; projectID: string; enqueue: (work: () => Promise<void>) => Promise<void>; close: () => void;
}) {
 const [draft, setDraft] = useState<NodeDraft>();
 const current = useRef<NodeDraft | undefined>(undefined);
 const history = useRef<{draft: NodeDraft; referencesEdited: boolean}[]>([]);
 const [models, setModels] = useState<ModelCapabilities[]>([]);
 const [error, setError] = useState("");
 const [picker, setPicker] = useState(false);
 const [source, setSource] = useState("画布节点");
 const [assets, setAssets] = useState<Asset[]>([]);
 const [saving, setSaving] = useState(false);
 const revision = useRef(0);
 const enqueueRef=useRef(enqueue);
 enqueueRef.current=enqueue;
 useEffect(() => {
  void Promise.all([Nodes.getNodeDraft(nodeID), Nodes.getNode(nodeID)]).then(async ([value, node]) => {
   const available = await Generation.listModels(node.type);
   setModels(available);current.current=value;setDraft(value);
  }).catch(cause=>setError(String(cause)));
 }, [nodeID]);
 const saveDraft = (value: NodeDraft, referencesEdited: boolean) => {
  current.current=value;setDraft(value);setSaving(true);const serial=++revision.current;
  void enqueue(async()=>{
   try {
    // 配置项保存使用最新引用，保持排队期间建立或删除的画布连线
    const next=referencesEdited?value:{...value,references:(await Nodes.getNodeDraft(nodeID)).references};
    const saved=await Nodes.saveNodeDraft(nodeID,next);
    if(serial===revision.current){current.current=saved;setDraft(saved);setError("");setSaving(false)}
   } catch(cause){setError(String(cause));setSaving(false);throw cause}
  }).catch(()=>{});
 };
 const applyDraftEdit = (nextDraft: NodeDraft) => {
  const previous=current.current;
  const referencesEdited=previous?.references!==nextDraft.references;
  if(previous)history.current.push({draft:structuredClone(previous),referencesEdited});
  saveDraft(nextDraft,referencesEdited);
 };
 const undoDraftEdit = () => {
  const previous=history.current.pop();
  if(previous)saveDraft(previous.draft,previous.referencesEdited);
 };
 const moveReferenceSlot = (index: number, direction: -1 | 1) => {
  const value=current.current;
  if(!value)return;
  const destination=index+direction;
  if(destination<0||destination>=value.references.length)return;
  const references=[...value.references];
  [references[index],references[destination]]=[references[destination]!,references[index]!];
  applyDraftEdit({...value,references});
 };
 const [canvasRevision,setCanvasRevision]=useState(0);
 useEffect(()=>{
  let active=true;
  const unsubscribe=events.resourceChanged.on(change=>{
   if(change.resource!=="node"&&change.resource!=="asset")return;
   void enqueueRef.current(async()=>{
    const [latest]=await Promise.all([Nodes.getNodeDraft(nodeID),Projects.getCanvas(projectID)]);
    if(!active)return;
    const value=current.current?{...current.current,references:latest.references,warnings:latest.warnings}:latest;
    current.current=value;setDraft(value);setCanvasRevision(value=>value+1);
   }).catch(cause=>{if(active)setError(String(cause))});
  });
  return ()=>{active=false;unsubscribe()};
 },[nodeID,projectID]);
 const model=models.find(value=>value.id===draft?.model_id);
 const mode=model?.modes.find(value=>value.id===draft?.input_mode);
 const roles=[...new Set(["reference",...(model?.modes.flatMap(value=>Object.keys(value.roles))??[])])];
 const accepted=new Set(Object.values(mode?.roles??{}).flat().filter(kind=>kind!=="text"));
 useEffect(()=>{
  if(!picker)return;
  let active=true;
  void (async()=>{
   let values: Asset[]=[];
   if(source==="本项目素材")values=await Assets.listProjectAssets(projectID);
   if(source==="画布节点"){
    const canvas=await Projects.getCanvas(projectID);
    values=await Promise.all(canvas.nodes.filter(({node})=>node.type!=="text"&&node.current_asset_id).map(({node})=>Assets.getAsset(node.current_asset_id)));
   }
   if(active)setAssets(values);
  })().catch(cause=>setError(String(cause)));
  return ()=>{active=false};
 },[picker,source,projectID,canvasRevision]);
 const add=(asset:Asset)=>{
  if(!current.current)return;
  if(!accepted.has(asset.kind)){setError("此媒体类型与当前输入模式不兼容");return}
  const role=Object.entries(mode?.roles??{}).find(([,kinds])=>kinds.includes(asset.kind))?.[0]??"reference";
  applyDraftEdit({...current.current,references:[...current.current.references,{kind:"independent_asset",source_node_id:"",asset_id:asset.id,role}]});setPicker(false);
 };
 return <aside className="node-configuration nodrag nowheel" role="dialog" aria-label="生成配置" data-testid="node-configuration-dock" tabIndex={-1}
 onPointerDown={event=>event.stopPropagation()} onWheel={event=>event.stopPropagation()}
 onKeyDown={event=>{
  event.stopPropagation();
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==="z"){event.preventDefault();undoDraftEdit()}
  if(event.key==="Escape"){if(picker)setPicker(false);else close()}
 }}>
 <header><h2>生成配置</h2><button aria-label="关闭生成配置" onClick={close}><X size={18}/></button></header>
 {error&&<p role="alert">{error}</p>}
 {!draft?<p>正在读取配置</p>:<>
 <label>模型<select aria-label="模型" value={draft.model_id} onChange={event=>applyDraftEdit({...draft,model_id:event.target.value})}>{models.map(value=><option key={value.id} value={value.id}>{value.label}</option>)}</select></label>
 <label>输入模式<select aria-label="输入模式" value={draft.input_mode} onChange={event=>applyDraftEdit({...draft,input_mode:event.target.value})}>
 {!model?.modes.some(value=>value.id===draft.input_mode)&&<option value={draft.input_mode}>{draft.input_mode}（不兼容）</option>}
 {model?.modes.map(value=><option key={value.id} value={value.id}>{value.label}</option>)}</select></label>
 <label>提示词<textarea aria-label="提示词" value={draft.prompt} onChange={event=>applyDraftEdit({...draft,prompt:event.target.value})}/></label>
 {model?.parameters.map(parameter=><label key={parameter.key}>{parameter.label}<select aria-label={parameter.label} value={draft.params[parameter.key]??""} onChange={event=>applyDraftEdit({...draft,params:{...draft.params,[parameter.key]:event.target.value}})}><option value="">请选择</option>{parameter.values.map(value=><option key={value}>{value}</option>)}</select></label>)}
 {(draft.warnings??[]).length>0&&<div role="status" className="compatibility-warning">{draft.warnings.map(value=><p key={value}>{value}</p>)}</div>}
 <h3>参考素材</h3>
 <ol>{draft.references.map((slot,index)=><li key={index} data-slot-asset={slot.asset_id}>
 {slot.media?.mime_type.startsWith("image/")&&<img src={slot.media.media_url} alt={slot.media.name}/>}
 <span>{slot.kind==="node_reference"?"节点关联素材":"独立素材"} · {slot.media?.name||slot.source_node_id||slot.asset_id}</span>
 <select aria-label={`参考素材 ${index+1} 用途`} value={slot.role} onChange={event=>applyDraftEdit({...draft,references:draft.references.map((value,position)=>position===index?{...value,role:event.target.value}:value)})}>{[...new Set([slot.role,...roles])].map(role=><option key={role}>{role}</option>)}</select>
 <button aria-label="上移参考素材" disabled={index===0} onClick={()=>moveReferenceSlot(index,-1)}><ArrowUp size={14}/></button>
 <button aria-label="下移参考素材" disabled={index===draft.references.length-1} onClick={()=>moveReferenceSlot(index,1)}><ArrowDown size={14}/></button>
 <button aria-label="移除参考素材" onClick={()=>applyDraftEdit({...draft,references:draft.references.filter((_,position)=>position!==index)})}><Trash2 size={14}/></button>
 </li>)}</ol>
 <button onClick={()=>setPicker(true)}><Plus size={16}/>添加参考素材</button><p aria-live="polite">{saving?"正在保存":"已保存"}</p>
 {picker&&<section className="asset-picker" role="dialog" aria-label="添加参考素材"><header><h3>添加参考素材</h3><button aria-label="关闭素材选择" onClick={()=>setPicker(false)}><X size={16}/></button></header>
 <div role="tablist">{["画布节点","本项目素材","本地上传"].map(value=><button role="tab" aria-selected={source===value} key={value} onClick={()=>setSource(value)}>{value}</button>)}</div>
 {source==="本地上传"?<button onClick={()=>{void (async()=>{const path=await MediaFiles.chooseMedia();if(path)add(await Assets.importMediaFile(projectID,path))})().catch(cause=>setError(String(cause)))}}>选择媒体文件</button>:<div>{assets.filter(value=>accepted.has(value.kind)).map((value,index)=><button key={`${value.id}-${index}`} onClick={()=>add(value)}>{value.name||value.id}</button>)}{!assets.some(value=>accepted.has(value.kind))&&<p>当前来源暂无兼容媒体，请切换来源或输入模式</p>}</div>}
 </section>}
 </>}
 </aside>;
}
