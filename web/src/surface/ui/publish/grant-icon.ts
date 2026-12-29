import type { BotGrant } from '@opencomputer/sdk/computer'
import { I } from '../icons'

export const iconOf = (kind: BotGrant['kind']) =>
  kind === 'repository' ? I.repo : kind === 'secret' ? I.secret : I.connection
