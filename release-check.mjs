import {prepublish} from './gate.mjs';
const result=await prepublish(process.env,fetch);
if(!result.ok){
 console.error('Publication halted during '+result.phase+'. Inspect private settings. No Lead was submitted.');
 process.exitCode=1;
}else console.log('Production settings, local encryption, Salesforce reader and Google negative control passed. No Lead submitted.');
