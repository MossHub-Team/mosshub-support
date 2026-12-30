import { z } from "zod";
import { detectLineEnding, normalizeLineEndings } from "./desktopCommander/lineEndingHandler";
import { runFuzzySearch } from "./desktopCommander/fuzzySearchCore";

export const documentCapability = "session-documents-v1";
const safe = (s: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffe\uffff\ud800-\udfff]/u.test(s);
const text = (max: number, min = 1) => z.string().min(min).max(max).refine(safe);
const id = z.number().int().min(1).max(16);
const revision = z.number().int().min(1).max(256);
const title = text(64).refine(s => !!s.trim() && !/[\r\n\t]/.test(s));
const format = z.enum(["txt","docx","xlsx"]);
export const docCommand = z.discriminatedUnion("kind", [
  z.strictObject({kind:z.literal("list")}),
  z.strictObject({kind:z.literal("create"),title,content:text(4096)}),
  z.strictObject({kind:z.literal("read"),id,offset:z.number().int().min(-2000).max(2000),length:z.number().int().min(1).max(100)}),
  z.strictObject({kind:z.literal("search"),id,query:text(128)}),
  z.strictObject({kind:z.literal("edit"),id,revision,old_string:text(1024),new_string:text(2048,0),expected_replacements:z.number().int().min(1).max(100)}),
  z.strictObject({kind:z.literal("append"),id,revision,content:text(4096)}),
  z.strictObject({kind:z.literal("export"),id,revision,format}),
]);
export type DocCommand = z.infer<typeof docCommand>;
export type DocumentAction = {op:"document";value:DocCommand};
export const validDocument = (v:unknown):v is DocCommand=>docCommand.safeParse(v).success;
const metadata = z.strictObject({id,title,revision,lines:z.number().int().min(1).max(2000)});
export const receiptSchema = z.strictObject({
  name:z.string().max(120).regex(/^MossHub-[\p{L}\p{N}_-]+-[0-9a-f]{10}\.(txt|docx|xlsx)$/u),
  bytes:z.number().int().min(1).max(2_000_000),
  sha256:z.string().regex(/^[0-9a-f]{64}$/),
});
const detail = z.discriminatedUnion("status",[
  z.strictObject({status:z.literal("list"),entries:z.array(metadata).max(16)}),
  z.strictObject({status:z.literal("created"),doc:metadata}),
  z.strictObject({status:z.literal("updated"),doc:metadata}),
  z.strictObject({status:z.literal("read"),doc:metadata,text:text(8192,0),start:z.number().int().min(0).max(2000),truncated:z.boolean()}),
  z.strictObject({status:z.literal("search"),doc:metadata,count:z.number().int().nonnegative().max(98304),hint:text(280,0),lines:z.array(z.number().int().min(1).max(2000)).max(32)}),
  z.strictObject({status:z.literal("saved"),doc:metadata,format,receipt:receiptSchema}),
  z.strictObject({status:z.literal("conflict"),doc:metadata,count:z.number().int().nonnegative().max(98304)}),
  z.strictObject({status:z.literal("stale"),doc:metadata}),
  z.strictObject({status:z.literal("missing")}),
  z.strictObject({status:z.literal("limit")}),
  z.strictObject({status:z.literal("invalid_table")}),
  z.strictObject({status:z.literal("save_failed")}),
]);
export type DocumentDetail = z.infer<typeof detail>;
export const validDocDetail = (d:unknown):d is DocumentDetail=>detail.safeParse(d).success;
export type DocumentFile = {title:string;content:string;format:z.infer<typeof format>};
export type SaveDocument = (doc:DocumentFile)=>Promise<z.infer<typeof receiptSchema>>;
export const documentTitles: Record<DocCommand["kind"],string> = {
  list:"查看本次文档", create:"新建文档", read:"读取草稿", search:"查找文字",
  edit:"修改文档", append:"追加内容", export:"保存到客户电脑",
};
export const documentFailures = {
  conflict:"匹配次数不符，未修改",stale:"版本已更新，请先读取最新版",missing:"本次会话中没有这份文档",
  limit:"文档超出本次处理范围",invalid_table:"表格列数不一致或超出范围",save_failed:"未能确认文件保存结果",
};
export function docFailed(d:DocumentDetail) {return Object.prototype.hasOwnProperty.call(documentFailures,d.status);}
type Draft={id:number;title:string;revision:number;content:string};
const lines=(text:string)=>normalizeLineEndings(text,"\n").split("\n");
const meta=(doc:Draft)=>({id:doc.id,title:doc.title,revision:doc.revision,lines:lines(doc.content).length});
const bytes=(value:string)=>new TextEncoder().encode(value).length;
function countMatches(s:string,q:string){
  let n=0;
  for(let i=s.indexOf(q);i!==-1;i=s.indexOf(q,i+q.length)) n++;
  return n;
}
function suggestion(rows:string[],query:string){
  if (query.length<3 || query.length>80) return "";
  let distance=Math.min(6, Math.ceil(query.length/3)+1);
  let hint="";
  for(const s of rows.slice(0,40)){
    if (!s || s.length>180) continue;
    const match=runFuzzySearch(s,query).result;
    if (match.distance<distance && safe(match.value)){distance=match.distance;hint=match.value;}
  }
  return hint;
}
// A room owns only drafts created during this agreement. It has no path
// resolver or OS file reader. The exporter receives content, not a destination.
export class SessionDocuments {
  private readonly drafts=new Map<number,Draft>();
  private readonly saved=new Map<string,Extract<DocumentDetail,{status:"saved"}>>();
  clear(){this.drafts.clear();this.saved.clear();}
  private fits(s:string){return bytes(s)<=96*1024 && lines(s).length<=2000;}
  async run(cmd:DocCommand,save:SaveDocument,active:()=>boolean):Promise<DocumentDetail>{
    if(!active()||!validDocument(cmd))return {status:"missing"};
    if(cmd.kind==="list")return {status:"list",entries:Array.from(this.drafts.values(),meta)};
    if(cmd.kind==="create"){
      if(this.drafts.size>=16||!this.fits(cmd.content))return {status:"limit"};
      const draft={id:this.drafts.size+1,title:cmd.title,revision:1,content:cmd.content};
      this.drafts.set(draft.id,draft);
      return {status:"created",doc:meta(draft)};
    }
    const draft=this.drafts.get(cmd.id);
    if(!draft)return {status:"missing"};
    const doc=meta(draft);
    if("revision" in cmd && draft.revision!==cmd.revision)return {status:"stale",doc};
    const rows=lines(draft.content);
    if(cmd.kind==="read"){
      const start=cmd.offset<0?Math.max(0,rows.length+cmd.offset):Math.min(cmd.offset,rows.length);
      const slice=rows.slice(start,start+cmd.length).join("\n");
      const text=slice.slice(0,8192).replace(/[\ud800-\udbff]$/,"");
      return {status:"read",doc,start,text,truncated:text.length!==slice.length||start+cmd.length<rows.length};
    }
    if(cmd.kind==="search"){
      const query=normalizeLineEndings(cmd.query,"\n");
      const source=rows.join("\n");
      const count=countMatches(source,query);
      const hits:number[]=[];
      for(let i=source.indexOf(query);i!==-1 && hits.length<32;i=source.indexOf(query,i+query.length)){
        const line=source.slice(0,i).split("\n").length;
        if(hits.at(-1)!==line)hits.push(line);
      }
      return {status:"search",doc,count,lines:hits,hint:count?"":suggestion(rows,query)};
    }
    if(cmd.kind==="export"){
      const key=[doc.id,doc.revision,cmd.format].join("-");
      const cached=this.saved.get(key);
      if(cached)return cached;
      if(cmd.format==="xlsx"){
        const grid=rows.at(-1)===""?rows.slice(0,-1):rows;
        const width=grid[0]?.split("\t").length??0;
        if(!width||width>26||grid.length*width>12000||grid.some(row=>row.split("\t").length!==width))return {status:"invalid_table"};
      }
      try{
        const receipt=await save({title:doc.title,content:draft.content,format:cmd.format});
        if(!active() || !receiptSchema.safeParse(receipt).success || !receipt.name.endsWith("."+cmd.format))return {status:"save_failed"};
        const result={status:"saved" as const,doc,format:cmd.format,receipt};
        this.saved.set(key,result);
        return result;
      }catch{return {status:"save_failed"};}
    }
    const ending=detectLineEnding(draft.content);
    let next:string;
    if(cmd.kind==="edit"){
      const find=normalizeLineEndings(cmd.old_string,"\n");
      const source=rows.join("\n");
      const count=countMatches(source,find);
      if(count!==cmd.expected_replacements)return {status:"conflict",doc,count};
      next=normalizeLineEndings(source.split(find).join(normalizeLineEndings(cmd.new_string,"\n")),ending);
    }else{
      next=draft.content+normalizeLineEndings(cmd.content,ending);
    }
    if(!next||!this.fits(next))return {status:"limit"};
    if(next!==draft.content){draft.content=next;draft.revision++;}
    return {status:"updated",doc:meta(draft)};
  }
}
