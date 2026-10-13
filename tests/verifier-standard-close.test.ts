import { expect, test } from "bun:test";
import { parseModelVerifierDecision } from "../src/workbench/mission/acceptance";
import { validatePdfQualityDecision, type PdfVisualReview } from "../src/workbench/pdf-visual-review";

const nonce="a".repeat(32), hash="b".repeat(64);
const pages=[{page:1,verdict:"FAIL" as const,notes:"Page 1: excessive whitespace and insufficient hierarchy."}];
const review:PdfVisualReview={sources:[{artifactId:"sample",sha256:hash,pageCount:1}],images:[],sheets:[{imageSha256:"c".repeat(64),artifactSha256:hash,pagesLeftToRight:[1]}],rendererSha256:"d".repeat(64)};
const body=`<RESULT>FAIL_RECOVERABLE</RESULT><REASON_CODE>business_visual_quality_gap</REASON_CODE><GAPS>Page 1 requires a clearer hierarchy.</GAPS><PAGE_REVIEW>${JSON.stringify([{sha256:hash,pages}])}</PAGE_REVIEW>`;
const frame=(close="</ZLP_VERIFY>")=>`<ZLP_VERIFY nonce="${nonce}">${body}${close}`;

test("standard closing tag delivers nonce-bound model FAIL and exact per-page review",()=>{
  const raw=frame(),decision=parseModelVerifierDecision(raw,nonce);
  expect(decision.status).toBe("FAIL_RECOVERABLE");
  expect(validatePdfQualityDecision(raw,decision,review)).toEqual([{sha256:hash,pages}]);
});
test("legacy nonce closing tag remains compatible",()=>{
  const raw=frame(`</ZLP_VERIFY nonce="${nonce}">`),decision=parseModelVerifierDecision(raw,nonce);
  expect(validatePdfQualityDecision(raw,decision,review)).toHaveLength(1);
});
for(const scenario of ["wrong-open","wrong-close","duplicate","nested","outside","missing-close","duplicate-result"]){
  test("frame integrity remains fail-closed: "+scenario,()=>{
    let raw=frame();
    if(scenario==="wrong-open")raw=raw.replace(nonce,"e".repeat(32));
    if(scenario==="wrong-close")raw=frame(`</ZLP_VERIFY nonce="${"e".repeat(32)}">`);
    if(scenario==="duplicate")raw+=frame();
    if(scenario==="nested")raw=`<ZLP_VERIFY nonce="${nonce}">${raw}</ZLP_VERIFY>`;
    if(scenario==="outside")raw="unrelated claim"+raw;
    if(scenario==="missing-close")raw=raw.replace("</ZLP_VERIFY>","");
    if(scenario==="duplicate-result")raw=raw.replace("<RESULT>","<RESULT>PASS</RESULT><RESULT>");
    expect(()=>parseModelVerifierDecision(raw,nonce)).toThrow();
  });
}
test("standard closing tag cannot turn a failed page into a quality PASS",()=>{
  const raw=frame().replace("FAIL_RECOVERABLE","PASS").replace("Page 1 requires a clearer hierarchy.","NONE");
  expect(()=>validatePdfQualityDecision(raw,parseModelVerifierDecision(raw,nonce),review)).toThrow();
});
