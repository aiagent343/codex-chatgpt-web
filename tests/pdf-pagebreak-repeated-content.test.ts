import {expect,test} from 'bun:test';
import {generateStructuredDocumentBytes,parseStructuredDocument} from '../src/artifacts/semantic-office-document';
import {validateDocumentArtifactBytes} from '../src/artifacts/document-verifier';

test('explicit page break tracks ordered content, not global uniqueness of a repeated sentence',async()=>{
  const body='# 标题\n\n资本接力。\n\n<!-- pagebreak -->\n\n## 下一章\n\n资本接力。';
  const spec=parseStructuredDocument(body);
  const bytes=await generateStructuredDocumentBytes(spec,'pdf');
  expect(validateDocumentArtifactBytes({bytes,filename:'repeat.pdf',type:'pdf',expectedSpec:spec}).analysis.preview.pageCount).toBe(2);
  const noBreak=await generateStructuredDocumentBytes(parseStructuredDocument(body.replace('<!-- pagebreak -->','')),'pdf');
  expect(()=>validateDocumentArtifactBytes({bytes:noBreak,filename:'wrong.pdf',type:'pdf',expectedSpec:spec})).toThrow(/page/);
},120000);
