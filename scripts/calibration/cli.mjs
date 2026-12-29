#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareCalibration,check } from './control.mjs';
import { startCalibration } from './start.mjs';
import { authorizeCalibration } from './handoff.mjs';
import { stopCalibration } from './stop.mjs';

export function argumentsFor(argv) {
  const command = argv[0];
  check(['prepare','authorize','start','finish','stop'].includes(command),'explicit_calibration_command_required');
  const spends = ['prepare','authorize','start'].includes(command);
  const flags = ['--apply',...(['authorize','start'].includes(command) ? ['--quiescence-verified'] : [])];
  const fields = ['--environment','--artifact-dir','--output-dir','--manifest-dir',
    ...(command !== 'prepare' ? ['--prepared'] : []),
    ...(spends ? ['--request','--evidence','--headroom','--provider-review','--provider-proof'] : [])];
  const args = {};
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...flags,...fields].includes(key) && !Object.hasOwn(args,key),'invalid_calibration_arguments');
    args[key] = flags.includes(key) ? true : argv[++index];
    check(args[key] === true || typeof args[key] === 'string' && args[key].length > 0 && !args[key].startsWith('--'),
      'invalid_calibration_arguments');
  }
  check(args['--environment'] === 'production' && flags.every(key => args[key] === true) &&
    fields.filter(key => key !== '--manifest-dir').every(key => args[key]),'explicit_production_calibration_required');
  return { command,args };
}
export async function main(argv = process.argv.slice(2),env = process.env) {
  const { command,args } = argumentsFor(argv);
  const options = { artifactDir:args['--artifact-dir'],outputDir:args['--output-dir'],manifestDir:args['--manifest-dir'],
    requestFile:args['--request'],evidenceFile:args['--evidence'],headroomFile:args['--headroom'],
    providerReviewFile:args['--provider-review'],providerProofFile:args['--provider-proof'],preparedFile:args['--prepared'],
    quiescenceVerified:args['--quiescence-verified'] === true,env };
  const result = command === 'prepare' ? await prepareCalibration(options)
    : command === 'authorize' ? await authorizeCalibration(options)
    : command === 'start' ? await startCalibration(options)
    : await stopCalibration(options,{ requireTerminal:command === 'finish' });
  console.log(JSON.stringify({ ok:true,operation:'production_calibration',phase:command,jobs:3,
    scansPaused:result.scansPaused,workerHardOff:result.workerHardOff,
    productionSpendingEnabled:false,weeklyScheduleEnabled:false,calibrationReview:'not_established' }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error(JSON.stringify({ ok:false,operation:'production_calibration',
    code:'calibration_failed_review_private_intent_no_retry',calibrationReview:'not_established' })); process.exitCode = 1; });
}
