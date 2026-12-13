#!/usr/bin/env node
import {main} from './status-admin.ts';
await main(['import-monitors',...process.argv.slice(2)]);
