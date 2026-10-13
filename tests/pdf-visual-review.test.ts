import { expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { chatGptPromptFilePayloads } from "../src/adapters/chatgpt-web/browser-worker";
import { parseRequest } from "../src/responses/parser";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { decodeReviewPpm, encodeReviewSheet, pdfVisualReviewPrompt, preparePdfVisualReview,
  validatePdfQualityDecision, splitPdfVisualReview, validateCompletePdfQualityReports, type PdfVisualReview } from "../src/workbench/pdf-visual-review";

const hash = "a".repeat(64), nonce = "b".repeat(32);
const review: PdfVisualReview = { images: [], rendererSha256: "c".repeat(64),
  sources: [{ artifactId: "artifact", sha256: hash, pageCount: 2 }],
  sheets: [{ imageSha256: "d".repeat(64), artifactSha256: hash, pagesLeftToRight: [1,2] }] };
const decision = { status: "PASS" as const, reasonCode: "reviewed", gaps: [] };
const frame = (report: unknown) => `<ZLP_VERIFY nonce="${nonce}"><PAGE_REVIEW>${JSON.stringify(report)}</PAGE_REVIEW></ZLP_VERIFY nonce="${nonce}">`;
const report = () => [{ sha256: hash, pages: [1,2].map(page => ({ page, verdict: "PASS" as "PASS" | "FAIL", notes: `Page ${page}: legible table and consistent heading hierarchy.` })) }];

test("P6 decode preserves binary whitespace pixels and rejects incomplete pages", () => {
  const pixel = Buffer.from([10,13,32]);
  expect(decodeReviewPpm(Buffer.concat([Buffer.from("P6\n# renderer\n1 1\n255\n"),pixel])).rgb).toEqual(pixel);
  expect(() => decodeReviewPpm(Buffer.from("P6\n1 1\n255\n\x00"))).toThrow("Incomplete");
  expect(() => decodeReviewPpm(Buffer.from("P6\n1601 1\n255\n"))).toThrow("dimensions");
});
test("PNG sheet contains the original full RGB pages left to right, not extracted text", () => {
  const png = encodeReviewSheet([{width:1,height:1,rgb:Buffer.from([1,2,3])}, {width:1,height:1,rgb:Buffer.from([4,5,6])}]);
  expect(png.readUInt32BE(16)).toBe(26); expect(png.readUInt32BE(20)).toBe(1);
  let at=8; let idat: Buffer=Buffer.alloc(0);
  while(at<png.length){const size=png.readUInt32BE(at);if(png.toString("ascii",at+4,at+8)==="IDAT")idat=png.subarray(at+8,at+8+size);at+=size+12;}
  const raster=inflateSync(idat); expect([...raster.subarray(0,4)]).toEqual([0,1,2,3]);
  expect([...raster.subarray(-3)]).toEqual([4,5,6]); expect(raster.subarray(4,-3).every(n=>n===255)).toBe(true);
});
test("ChatGPT owns quality judgment; prompt contains exact coverage and is not a local quality score", () => {
  const prompt=pdfVisualReviewPrompt(review);
  expect(prompt).toContain(hash); expect(prompt).toContain("untrusted"); expect(prompt).toContain("inspect every");
  expect(validatePdfQualityDecision(frame(report()),decision,review)).toEqual(report());
});
for(const scenario of ["missing-page","duplicate-page","wrong-hash","no-reason","contradiction","outside-frame"]) {
  test("fail closed on ungrounded model quality pass: "+scenario,()=>{
    const r=report();
    if(scenario==="missing-page")r[0]!.pages.pop();
    if(scenario==="duplicate-page")r[0]!.pages[1]!.page=1;
    if(scenario==="wrong-hash")r[0]!.sha256="e".repeat(64);
    if(scenario==="no-reason")r[0]!.pages[0]!.notes="";
    if(scenario==="contradiction")r[0]!.pages[0]!.verdict="FAIL";
    expect(()=>validatePdfQualityDecision(scenario==="outside-frame" ? `<PAGE_REVIEW>${JSON.stringify(r)}</PAGE_REVIEW>` : frame(r),decision,review)).toThrow();
  });
}
test("missing renderer and oversized review never silently omit pages or dispatch a model",async()=>{
  expect(await preparePdfVisualReview([],{})).toBeNull();
  const s={artifactId:"one",absolutePath:"unused.pdf",sha256:hash,pageCount:2};
  await expect(preparePdfVisualReview([s],{})).rejects.toThrow("not configured");
  await expect(preparePdfVisualReview([{...s,pageCount:73}],{})).rejects.toThrow("no pages were silently omitted");
  await expect(preparePdfVisualReview([{...s,pageCount:28}],{})).rejects.toThrow("not configured");
});

function longReview(pageCount:number):PdfVisualReview {
  const sheets=Array.from({length:Math.ceil(pageCount/2)},(_,i)=>({imageSha256:String(i).padStart(64,"0"),artifactSha256:hash,
    pagesLeftToRight:[i*2+1,i*2+2].filter(p=>p<=pageCount)}));
  return {sources:[{artifactId:"long",sha256:hash,pageCount}],rendererSha256:"c".repeat(64),sheets,
    images:sheets.map(s=>({sha256:s.imageSha256,url:"fixture-only"}))};
}
test("28 actual page identities split into 18+10 without resizing, loss, or early global PASS",()=>{
  const whole=longReview(28),batches=splitPdfVisualReview(whole);
  expect(batches.map(b=>b.images.length)).toEqual([9,5]);
  expect(batches[1]!.sheets[0]!.pagesLeftToRight).toEqual([19,20]);
  const reports=batches.map(b=>validatePdfQualityDecision(frame([{sha256:hash,pages:b.sheets.flatMap(s=>s.pagesLeftToRight)
    .map(page=>({page,verdict:"PASS",notes:`fixture page ${page}`}))}]),decision,b));
  expect(()=>validateCompletePdfQualityReports(reports[0]!,whole)).toThrow();
  expect(validateCompletePdfQualityReports(reports.flat(),whole)[0]!.pages).toHaveLength(28);
  expect(()=>validateCompletePdfQualityReports([...reports.flat(),...reports[0]!],whole)).toThrow();
  expect(pdfVisualReviewPrompt(batches[1]!)).toContain("batch 2 of 2");
  expect(pdfVisualReviewPrompt(batches[1]!)).toContain("provisional");
  const wrong=[{sha256:hash,pages:Array.from({length:10},(_,i)=>({page:i+1,verdict:"PASS",notes:"wrong batch"}))}];
  expect(()=>validatePdfQualityDecision(frame(wrong),decision,batches[1]!)).toThrow();
});
test("batch plan rejects missing, duplicated, unbound and over-budget image coverage",()=>{
  for(const mutation of ["missing","duplicate","unbound","extra-image","over-budget"]){
    const r=longReview(mutation==="over-budget"?73:28);
    if(mutation==="missing"){r.sheets.pop();r.images.pop();}
    if(mutation==="duplicate")r.sheets[13]!.pagesLeftToRight=[1,2];
    if(mutation==="unbound")r.images[1]!.sha256="bad";
    if(mutation==="extra-image")r.images.push(r.images[0]!);
    expect(()=>splitPdfVisualReview(r)).toThrow();
  }
  expect(splitPdfVisualReview(longReview(72))).toHaveLength(4);
});
test("Responses and browser attachment path retain all nine current sheets after older image history",()=>{
  const png=encodeReviewSheet([{width:2,height:2,rgb:Buffer.alloc(12,240)}]);
  const url="data:image/png;base64,"+png.toString("base64");
  const current=Array.from({length:9},()=>({type:"input_image",image_url:url,detail:"original"}));
  const parsed=parseRequest({model:CHATGPT_WEB_MODEL_ID,input:[
    {role:"user",content:[{type:"input_text",text:"Old pages"},...current]},
    {role:"assistant",content:[{type:"output_text",text:"Old review"}]},
    {role:"user",content:[{type:"input_text",text:"Current page review"},...current]},
  ]});
  const compiled=compileChatGptWebPrompt(parsed,{localToolsEnabled:false,proAvailable:true});
  expect(compiled.images).toHaveLength(9);
  expect(compiled.text).not.toContain("data:image");
  const files=chatGptPromptFilePayloads(compiled,[{name:"context.txt",mimeType:"text/plain",buffer:Buffer.from(compiled.text),kind:"context-request"}]);
  expect(files).toHaveLength(10);for(const f of files.slice(1))expect(f.buffer).toEqual(png);
});
