import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, appendFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { MediaRenderer } from './media-runtime.js';
import type { AudioPreparationInput, MediaRenderInput } from './media-contract.js';

const MAX_BYTES = 128 * 1024 * 1024;
type BlobRecord = { owner: string; file: string; size: number; received: number; mimeType: string; touched: number; digest?: string; result?: boolean };
type MediaJob = { owner: string; state: 'running' | 'completed' | 'failed'; inputIds: string[]; stopRequested?: boolean; result?: Record<string, unknown>; error?: string; work: Promise<void> };

/** App media work only. No Runtime proxy, filesystem path, secret or native data identity crosses this boundary. */
export class RemoteMediaProvider {
  private closed = false;
  private blobs = new Map<string, BlobRecord>();
  private jobs = new Map<string, MediaJob>();
  private activeCalls = new Set<Promise<void>>();
  private closing: Promise<void> | undefined;
  constructor(private media: MediaRenderer, private root: string) {}
  private blob(owner: string, id: string, complete = true) {
    const record = this.blobs.get(id);
    if (!record || record.owner !== owner || (complete && record.received !== record.size)) throw new Error('This client has no complete media with that ID.');
    record.touched = Date.now(); return record;
  }
  private job(owner: string, id: string) {
    const record = this.jobs.get(id);
    if (!record || record.owner !== owner) throw new Error('This client has no media operation with that ID.');
    return record;
  }
  /** Directly invokes one media operation for a verified caller over Mode-2 pc-app-tunnel. */
  handleOperation(owner: string, operation: string, input: Record<string, unknown>): Promise<unknown> {
    const call = this.dispatch(owner, operation, input);
    const tracked = call.then(() => undefined, () => undefined).finally(() => {
      this.activeCalls.delete(tracked);
    });
    this.activeCalls.add(tracked);
    return call;
  }
  private async dispatch(owner: string, operation: string, input: Record<string, any>): Promise<unknown> {
    if (this.closed || !owner) throw new Error('The PC media scope ended.');
    if (operation === 'inspect') return this.media.inspect();
    if (operation === 'pipeline') return this.media.pipelineContext(input);
    if (operation === 'checkpoint') return this.media.checkpoint(input.input);
    if (operation === 'subtitles') return this.media.exportSubtitles(input as never);
    if (operation === 'upload') {
      if (input.action === 'begin') {
        for (const [key, value] of this.blobs) if (!value.result && Date.now() - value.touched > 30 * 60_000 && ![...this.jobs.values()].some(job => job.state === 'running')) { await rm(value.file,{force:true});this.blobs.delete(key); }
        if (this.blobs.size >= 64 || [...this.blobs.values()].reduce((sum,blob)=>sum+blob.size,0)+input.size > 512*1024*1024 || !['image/png','image/jpeg','image/webp','video/mp4','video/webm','audio/mpeg','audio/wav','audio/ogg','audio/flac'].includes(input.mimeType)
          || !Number.isSafeInteger(input.size) || input.size < 1 || input.size > MAX_BYTES) throw new Error('Unsupported or excessive staged media.');
        const id = randomUUID(); await mkdir(this.root, { recursive:true });
        this.blobs.set(id,{owner,file:path.join(this.root,id),size:input.size,received:0,mimeType:input.mimeType,touched:Date.now()}); return {id};
      }
      const blob = this.blob(owner,input.id,false);
      if (input.action === 'append') {
        if (blob.digest || input.offset !== blob.received || typeof input.data !== 'string' || input.data.length > 87384 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.data)) throw new Error('Invalid media chunk.');
        const bytes = Buffer.from(input.data,'base64');
        if (!bytes.length || bytes.length > 65536 || blob.received + bytes.length > blob.size) throw new Error('Media chunk exceeds the declared size.');
        await appendFile(blob.file,bytes);blob.received += bytes.length;return {received:blob.received};
      }
      if (input.action !== 'finish' || blob.received !== blob.size) throw new Error('The media upload is incomplete.');
      blob.digest = 'sha256:'+createHash('sha256').update(await readFile(blob.file)).digest('hex');return {id:input.id};
    }
    if (operation === 'operation.read') {
      const job=this.jobs.get(input.id);
      // Missing and another caller's objects have the same non-disclosing result.
      if (!job || job.owner !== owner) return {state:'unknown'};
      return {state:job.state,result:job.result,error:job.error};
    }
    if (operation === 'operation.stop') {
      const job = this.job(owner, input.id);
      if (job.state === 'running') job.stopRequested = true;
      await this.media.cancel(input.id);
      return { requested: true };
    }
    if (operation === 'operation.release') {
      const job = this.job(owner,input.id);
      if (job.state === 'running') throw new Error('A running operation cannot be released.');
      const ids = new Set([...job.inputIds, ...(typeof job.result?.blobId === 'string' ? [job.result.blobId] : [])]);
      for (const id of ids) {
        const blob = this.blobs.get(id);
        if (blob?.owner === owner) { await rm(blob.file,{force:true});this.blobs.delete(id); }
      }
      this.jobs.delete(input.id);return {released:true};
    }
    if (operation === 'result.read') {
      const blob=this.blob(owner,input.id);if (!blob.digest || !Number.isSafeInteger(input.offset)||input.offset<0||input.offset>=blob.size) throw new Error('Invalid result range.');
      const { open } = await import('node:fs/promises');const file=await open(blob.file,'r');
      try { const size=Math.min(131072,blob.size-input.offset),bytes=Buffer.alloc(size);const read=await file.read(bytes,0,size,input.offset);if(read.bytesRead!==size)throw new Error('Incomplete media result.');return {data:bytes.toString('base64'),offset:input.offset,nextOffset:input.offset+size,size:blob.size,digest:blob.digest,mimeType:blob.mimeType}; }
      finally { await file.close(); }
    }
    if (!['render.start','audio.start'].includes(operation)) throw new Error('Unknown OpenMontage media operation.');
    const id = operation === 'render.start' ? input.renderId : input.operationId;
    if (this.jobs.has(id)) throw new Error('This operation ID already exists; read its original result.');
    if (this.jobs.size >= 32 || [...this.jobs.values()].some(job=>job.state==='running')) throw new Error('Wait for the current media operation to finish.');
    // Bind each opaque input to the real caller before dispatching the worker.
    const read = async (id: string) => {const blob=this.blob(owner,id);if(!blob.digest)throw new Error('Finish the upload first.');return {bytes:new Uint8Array(await readFile(blob.file)),mimeType:blob.mimeType};};
    let work: () => Promise<{bytes:Uint8Array;mimeType:string;[key:string]:unknown}>;
    if (operation === 'render.start') {
      const ids = input.scenes.flatMap((scene: Record<string, string>)=>[scene.visual,...(scene.narration?[scene.narration]:[])]).concat(input.music?[input.music]:[]);
      if (ids.reduce((sum:number,key:string)=>sum+this.blob(owner,key).size,0)>64*1024*1024) throw new Error('The current render input exceeds 64 MiB.');
      const scenes: MediaRenderInput['scenes'][number][]=[];
      for(const scene of input.scenes) {const visual=await read(scene.visual),audio=scene.narration?await read(scene.narration):undefined;scenes.push({...scene,visual:visual.bytes,visualMimeType:visual.mimeType,narration:audio?.bytes,narrationMimeType:audio?.mimeType});}
      const music=input.music?await read(input.music):undefined;
      work=async()=>({...await this.media.render({renderId:input.renderId,scenes,music,editDecisions:input.editDecisions,subtitles:input.subtitles})});
    } else {const source=await read(input.source);work=async()=>({...await this.media.prepareAudio({...input,bytes:source.bytes,mimeType:source.mimeType} as AudioPreparationInput)});}
    const inputIds: string[] = operation === 'render.start' ? input.scenes.flatMap((scene: Record<string,string>)=>[scene.visual,...(scene.narration?[scene.narration]:[])]).concat(input.music?[input.music]:[]) : [input.source];
    const job:MediaJob={owner,state:'running',inputIds,work:Promise.resolve()};this.jobs.set(id,job);
    job.work=(async()=>{
      let stagedFile: string | undefined;
      try {
        const result = await work();
        if (this.closed) { job.state = 'failed'; job.error = 'The PC media scope ended.'; return; }
        if (job.stopRequested) { job.state = 'failed'; job.error = 'Video rendering was canceled.'; return; }
        if (!(result.bytes instanceof Uint8Array) || !result.bytes.byteLength) {
          throw new Error('The media worker returned empty output.');
        }
        const blobId = randomUUID();
        await mkdir(this.root, { recursive: true });
        stagedFile = path.join(this.root, blobId);
        await writeFile(stagedFile, result.bytes);
        if (this.closed || job.stopRequested) {
          await rm(stagedFile, { force: true }).catch(() => undefined);
          job.state = 'failed';
          job.error = this.closed ? 'The PC media scope ended.' : 'Video rendering was canceled.';
          return;
        }
        const digest = 'sha256:' + createHash('sha256').update(result.bytes).digest('hex');
        this.blobs.set(blobId, { owner, file: stagedFile, size: result.bytes.byteLength, received: result.bytes.byteLength, mimeType: result.mimeType, touched: Date.now(), digest, result: true });
        const { bytes, ...metadata } = result;
        job.result = { ...metadata, blobId };
        job.state = 'completed';
      } catch (cause) {
        if (stagedFile) await rm(stagedFile, { force: true }).catch(() => undefined);
        job.state = 'failed';
        job.error = cause instanceof Error ? cause.message : String(cause);
      }
    })();
    return {id};
  }
  close(): Promise<void> {
    return this.closing ??= (async()=>{this.closed=true;await Promise.all([...this.activeCalls]);await this.media.dispose();await Promise.all([...this.jobs.values()].map(job=>job.work));
      // This directory is a unique Host-owned temporary child, never a project or asset root.
      if (!path.basename(this.root).startsWith('openmontage-remote-')) throw new Error('Unexpected remote media cleanup directory.');
      await rm(this.root,{recursive:true,force:true});this.blobs.clear();this.jobs.clear();})();
  }
}
