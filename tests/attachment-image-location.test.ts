import {expect,test} from 'bun:test';
import {compileChatGptWebPrompt} from '../src/adapters/chatgpt-web/prompt';
import {parseRequest} from '../src/responses/parser';
import {CHATGPT_WEB_MODEL_ID} from '../src/adapters/chatgpt-web/model';
test('relay distinguishes attached pixels from local filesystem paths without hiding local tools',()=>{
 const imageUrl='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4nGP4z8DwHwwZGP6DAQBJyAn3FGMynQAAAABJRU5ErkJggg==';
 const request=parseRequest({model:CHATGPT_WEB_MODEL_ID,input:[{role:'user',content:[{type:'input_text',text:'Inspect attached page. A separate real local image is F:\\report\\plot.png.'},{type:'input_image',image_url:imageUrl}]}],tools:[{type:'function',name:'view_image',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}]});
 const compiled=compileChatGptWebPrompt(request,{localToolsEnabled:false,proAvailable:true},undefined,true,'9'.repeat(32));
 expect(compiled.images).toHaveLength(1);expect(compiled.images[0]!.imageUrl).toBe(imageUrl);
 expect(compiled.text).toContain('attachment identifiers, not filesystem paths');
 expect(compiled.text).toContain('real local path established by the task context');
 expect(compiled.text).toContain('"attachment_ref":"codex-input-image-1"');
 expect(compiled.text).toContain('"name":"view_image"');
 expect(compiled.text).toContain('F:\\\\report\\\\plot.png');
 expect(compiled.text).not.toContain(imageUrl);
});
