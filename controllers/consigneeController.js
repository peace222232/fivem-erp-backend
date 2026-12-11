import Consignee from '../models/Consignee.js';
import { makePartyController } from './partyControllerFactory.js';

export const consigneeController = makePartyController({
  Model: Consignee,
  codeField: 'consigneeCode',
  nameField: 'consigneeName',
  prefix: 'C',
  label: 'Consignee',
  extraFields: ['contactNo', 'serviceTaxNo'],
});
