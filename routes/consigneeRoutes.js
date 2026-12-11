import { consigneeController } from '../controllers/consigneeController.js';
import { makePartyRouter } from './partyRoutes.js';

export default makePartyRouter(consigneeController);
