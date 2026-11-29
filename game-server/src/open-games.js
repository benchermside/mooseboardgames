// The lobby's open game for this match. Its ID is the match ID. Once the
// match is over, the record is no use to anyone, so the server deletes it on
// its way out. The lobby still answers "how did it end?" from the match
// record (GET /open-games/{id}/match).
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export class OpenGamesTable {
    /**
     * tableName: e.g. mooseboardgames-open_games-dev
     * endpoint: only for DynamoDB Local, e.g. http://localhost:8000
     */
    constructor({ tableName, region, endpoint }) {
        this.tableName = tableName;
        this.client = DynamoDBDocumentClient.from(new DynamoDBClient({ region, endpoint }));
    }

    /** Delete the open game. Deleting one that's already gone is fine. */
    async delete(openGameID) {
        await this.client.send(new DeleteCommand({
            TableName: this.tableName,
            Key: { open_game_id: openGameID },
        }));
    }
}
