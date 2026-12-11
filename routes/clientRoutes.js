import { clientController } from '../controllers/clientController.js';
import { makePartyRouter } from './partyRoutes.js';

export default makePartyRouter(clientController);
