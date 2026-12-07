import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { InputPreparationJournal } from '../../../src/agent/chatpage/input-journal';

it('persists the submit boundary across restart and keeps all batched messages consistent', async () => {
  const root=await mkdtemp(join(tmpdir(),'input-journal-'));
  try {
    const source={scope:'dm:owner',generation:0,messages:[{messageId:'one'},{messageId:'two'}] as NormalizedMessage[]};
    const journal=new InputPreparationJournal(root),target={clientId:'bridge',browserInstanceId:'profile'};
    await journal.queue(source,target);await journal.update(source,'uploading');
    expect((await new InputPreparationJournal(root).load()).map(row=>row.phase)).toEqual(['uploading','uploading']);
    await journal.update(source,'submitting');
    const rows=await new InputPreparationJournal(root).load();
    expect(rows.every(row=>row.phase==='submitting'&&row.target?.clientId==='bridge')).toBe(true);
    await journal.queue(source,target);
    expect((await journal.load()).every(row=>row.phase==='submitting')).toBe(true);
  } finally {await rm(root,{recursive:true,force:true});}
});
