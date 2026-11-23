/** A folder's sessions untouched for this long fold under one row (user 11-23: 大于七天默认折叠). */
export const OLDER_AFTER_MS=7*24*60*60*1000;

/** Splits a folder's sessions (newest first) into the ones shown and the ones folded away.
 * `pinned` keeps a session visible whatever its age: running ones and the one that is open. */
export function splitByAge(rows,{now=Date.now(),pinned=()=>false}={}){
  const recent=[],older=[];
  for(const s of rows){
    const at=Date.parse(s?.updatedAt??'');
    (pinned(s)||!Number.isFinite(at)||now-at<OLDER_AFTER_MS?recent:older).push(s);
  }
  return {recent,older};
}

/** The ids from one clicked row to another, inclusive, in the order the rows are shown (Shift+click). */
export function rangeBetween(order,from,to){
  const a=order.indexOf(from),b=order.indexOf(to);
  if(a<0||b<0)return to===undefined?[]:[to];
  return a<=b?order.slice(a,b+1):order.slice(b,a+1);
}
