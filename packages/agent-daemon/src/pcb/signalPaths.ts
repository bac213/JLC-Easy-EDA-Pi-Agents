import type { Body, Pin } from './scene.js';

export const ground = /(?:^|[_+\-/])[ADP]?GND\w*(?:$|[_+\-/])/i;
export const common = /(?:^|[_+\-/])(?:[ADP]?GND\w*|V(?:CC|DD|SS|BAT|BUS|IN|OUT|REF)\w*|[ADP]?\d+(?:\.\d+)?V\d*)(?:$|[_+\-/])/i;
export type SignalIndex = Map<string,{body:Body;pin:Pin}[]>;
// Keep unconfirmed population in the index so its presence can veto a
// supposedly unique branch. It never proves that a part is fitted.
export function nonDnpContacts(parts:Body[]):SignalIndex {
  const contacts:SignalIndex=new Map();
  for(const body of parts) for(const pin of body.pins) {
    if(!pin.net || body.addIntoBom===false) continue;
    const list=contacts.get(pin.net)??[];
    list.push({body,pin}); contacts.set(pin.net,list);
  }
  return contacts;
}
type Step = { ref:string; name?:string; net:string };
export type SignalPath = { via:Step[]; ref:string; pin:string; name?:string };

// Traverse resistor topology for review only. Keep each electrical net intact.
// Unknown population, repeated identities and large nets stop inference.
export function signalPaths(index:SignalIndex, refs:Map<string,number>, anchor:Body, start:string) {
  const paths:SignalPath[]=[];
  let uncertain=false;
  const queue:{net:string;via:Step[]}[]=[{net:start,via:[]}];
  const seen=new Set([start]);
  for (const {net,via} of queue) {
    const contacts=index.get(net)??[];
    if (!net || common.test(net)) continue;
    if (contacts.length>16 || new Set(contacts.map(e=>e.body)).size>8) {
      uncertain=true;
      continue;
    }
    for (const {body,pin} of contacts) {
      if (body===anchor || body.addIntoBom===false) continue;
      const {ref,name}=body;
      if (/^[RC]\d+$/i.test(ref) && body.pins.length===2) {
        if (!/^R/i.test(ref)) continue;
        const next=body.pins.find(p=>p!==pin)!.net;
        if (!next || common.test(next) || seen.has(next)) continue;
        if (!index.get(next)?.some(e=>e.body!==body && e.body.addIntoBom!==false)) continue;
        if (body.addIntoBom!==true || refs.get(ref.toUpperCase())!==1 || via.length>=3 || queue.length>=16) {
          uncertain=true;
          continue;
        }
        seen.add(next);
        queue.push({net:next,via:[...via,{ref,name,net:next}]});
      } else if (via.length) {
        if (body.addIntoBom!==true || !ref || refs.get(ref.toUpperCase())!==1 || !pin.number) {
          uncertain=true;
          continue;
        }
        paths.push({via,ref,name,pin:pin.number});
        if (paths.length===8) return {paths,uncertain:true};
      }
    }
  }
  return {paths,uncertain};
}
