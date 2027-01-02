// Existing reported D1 usage response projection, separated from the
// operational query/clock. These are partial reported values only, never
// complete metering, native provenance, accepted headroom or a proof.
const DAY=86400;
export const D1_DAILY_REPORT_LIMIT=100;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const empty=()=>({d1RowsRead:null,d1RowsWritten:null,accountD1RowsRead:null,accountD1RowsWritten:null});
const reported=values=>({disposition:'reported_partial_values',values});

export function projectReportedD1DailyUsage({envelope,selectedDatabase,peerDatabase,start,end}={}){
  // The existing caller computes one UTC midnight-to-request-second
  // interval and skips an empty window. The supplied-input seam accepts
  // only that same interval, no clock or request defaults.
  if(!integer(start)||!integer(end)||end<=start||start!==Math.floor(end/DAY)*DAY||
      !object(selectedDatabase)||!object(peerDatabase))return reported(empty());
  const rows=envelope?.result,info=envelope?.result_info;
  const utc=(value,expected)=>typeof value==='string'&&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)&&
    Date.parse(value)===expected*1000;
  const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
  // Insights is a top-N list, not pagination. A result at the cap may
  // omit billed databases (including deleted ones). Preserve the original
  // accepted reported row and UTC coordinate checks exactly.
  if(!Array.isArray(rows)||rows.length===0||rows.length>=D1_DAILY_REPORT_LIMIT||
      Object.keys(rows).length!==rows.length||Array.from({length:rows.length},(_,i)=>i).some(i=>!Object.hasOwn(rows,i))||
      !object(info)||info.count!==rows.length||info.order_by!=='rows_read'||
      !object(info.query_window)||!utc(info.query_window.from,start)||!utc(info.query_window.to,end)||
      !rows.every((row,i)=>object(row)&&uuid(row.database_id)&&
        (row.database_name===null||(typeof row.database_name==='string'&&row.database_name.length>0))&&
        integer(row.queries)&&integer(row.rows_read)&&integer(row.rows_written)&&
        (i===0||rows[i-1].rows_read>=row.rows_read))||
      new Set(rows.map(row=>row.database_id.toLowerCase())).size!==rows.length)return reported(empty());
  const owned=rows.find(row=>row.database_id===selectedDatabase.id);
  const other=rows.find(row=>row.database_id===peerDatabase.id);
  if((owned&&owned.database_name!==selectedDatabase.name)||(other&&other.database_name!==peerDatabase.name))
    return reported(empty());
  const values=empty();
  // Keep every reported database, including deleted/unrelated identities;
  // the result exposes only aggregates. No omitted owned row becomes zero.
  // Late completed batches still make every observed value partial.
  for(const [field,localKey,accountKey] of [
    ['rows_read','d1RowsRead','accountD1RowsRead'],
    ['rows_written','d1RowsWritten','accountD1RowsWritten'],
  ]){
    values[localKey]=owned?owned[field]:null;
    const total=rows.reduce((sum,row)=>sum+row[field],0);
    values[accountKey]=integer(total)?total:null;
  }
  return reported(values);
}
