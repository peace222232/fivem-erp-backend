import Client from '../models/Client.js';
import { makePartyController } from './partyControllerFactory.js';

export const clientController = makePartyController({
  Model: Client,
  codeField: 'partyCode',
  nameField: 'partyName',
  prefix: 'P',
  label: 'Client',
});
