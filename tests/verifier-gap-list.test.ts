import {expect,test} from 'bun:test';
import {parseModelVerifierDecision} from '../src/workbench/mission/acceptance';
const nonce='8'.repeat(32);
const frame=(gaps:string,status='FAIL_RECOVERABLE')=>`<ZLP_VERIFY nonce="${nonce}"><RESULT>${status}</RESULT><REASON_CODE>visual_quality</REASON_CODE>${gaps}</ZLP_VERIFY>`;
test('ordered repeated GAPS are one negative quality finding list, not competing verdicts',()=>{
 const result=parseModelVerifierDecision(frame('<GAPS>Page 1: weak hierarchy.</GAPS><GAPS>Page 8: excess whitespace.\nPage 10: poor ending.</GAPS>'),nonce);
 expect(result).toEqual({status:'FAIL_RECOVERABLE',reasonCode:'visual_quality',gaps:['Page 1: weak hierarchy.','Page 8: excess whitespace.','Page 10: poor ending.']});
});
test('a single existing multiline list and NONE remain compatible',()=>{
 expect(parseModelVerifierDecision(frame('<GAPS>a\nb</GAPS>'),nonce).gaps).toEqual(['a','b']);
 expect(parseModelVerifierDecision(frame('<GAPS>NONE</GAPS>','PASS'),nonce).gaps).toEqual([]);
});
for(const gaps of ['', '<GAPS>a', '<GAPS>a</GAPS></GAPS>', '<GAPS><GAPS>a</GAPS></GAPS>', '<GAPS>NONE</GAPS><GAPS>defect</GAPS>', '<GAPS>NONE</GAPS><GAPS>NONE</GAPS>', '<GAPS><RESULT>PASS</RESULT></GAPS>']){
 test('incomplete, nested or contradictory gap list stays rejected: '+gaps,()=>expect(()=>parseModelVerifierDecision(frame(gaps),nonce)).toThrow());
}
test('multiple defects cannot become PASS',()=>expect(()=>parseModelVerifierDecision(frame('<GAPS>a</GAPS><GAPS>b</GAPS>','PASS'),nonce)).toThrow());
