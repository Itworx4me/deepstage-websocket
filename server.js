/**
 * Deep Stage WebSocket Server
 * 
 * Real-time multiplayer server for the NHRA Christmas Tree Game
 * 
 * Hosted on Railway - automatically uses PORT environment variable
 */

const WebSocket = require('ws');
const http = require('http');
const url = require('url');

// Configuration - Railway provides PORT automatically
const PORT = process.env.PORT || 8080;

// Match state storage
const matches = new Map();
const userConnections = new Map();

// Create HTTP server
const server = http.createServer((req, res) => {
    // Health check endpoint
    if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ 
            status: 'ok', 
            connections: userConnections.size,
            matches: matches.size 
        }));
        return;
    }
    
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Deep Stage WebSocket Server');
});

// Create WebSocket server
const wss = new WebSocket.Server({ server });

// Connection handler
wss.on('connection', (ws, req) => {
    console.log('New connection');
    
    ws.isAlive = true;
    ws.userId = null;
    ws.matchId = null;
    
    ws.on('pong', () => {
        ws.isAlive = true;
    });
    
    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            handleMessage(ws, data);
        } catch (e) {
            console.error('Invalid message:', e);
        }
    });
    
    ws.on('close', () => {
        handleDisconnect(ws);
    });
    
    ws.on('error', (error) => {
        console.error('WebSocket error:', error);
    });
});

// Message handler
function handleMessage(ws, data) {
    switch (data.type) {
        case 'join':
            handleJoin(ws, data);
            break;
            
        case 'stage':
            handleStage(ws, data);
            break;
            
        case 'launch':
            handleLaunch(ws, data);
            break;
            
        case 'leave':
            handleLeave(ws, data);
            break;
            
        default:
            console.log('Unknown message type:', data.type);
    }
}

// Join a match
function handleJoin(ws, data) {
    const { match_id, user_id, tree_mode } = data;
    
    if (!match_id || !user_id) {
        ws.send(JSON.stringify({ type: 'error', message: 'Missing match_id or user_id' }));
        return;
    }
    
    ws.userId = user_id;
    ws.matchId = match_id;
    
    // Store connection
    userConnections.set(user_id, ws);
    
    // Get or create match state
    let match = matches.get(match_id);
    if (!match) {
        match = {
            match_id,
            tree_mode: tree_mode || 'sportsman',
            player1_user_id: 0,
            player2_user_id: 0,
            player1_staged: false,
            player2_staged: false,
            player1_launched: false,
            player2_launched: false,
            player1_reaction_time: null,
            player2_reaction_time: null,
            player1_foul: false,
            player2_foul: false,
            status: 'waiting',
            countdown_started: false,
            green_light_time: 0
        };
        matches.set(match_id, match);
    }
    
    // Assign player slot
    if (match.player1_user_id === 0) {
        match.player1_user_id = user_id;
    } else if (match.player2_user_id === 0 && match.player1_user_id !== user_id) {
        match.player2_user_id = user_id;
        match.status = 'staging';
    }
    
    // Send current match state
    ws.send(JSON.stringify({
        type: 'match_joined',
        match: match
    }));
    
    // Notify other player
    broadcastToMatch(match_id, {
        type: 'player_joined',
        user_id,
        match
    }, user_id);
    
    console.log(`User ${user_id} joined match ${match_id}`);
}

// Handle player staging
function handleStage(ws, data) {
    const match = matches.get(ws.matchId);
    if (!match) return;
    
    const playerNum = getPlayerNumber(match, ws.userId);
    if (playerNum === 0) return;
    
    if (playerNum === 1) {
        match.player1_staged = true;
    } else {
        match.player2_staged = true;
    }
    
    // Broadcast update
    broadcastToMatch(ws.matchId, {
        type: 'player_staged',
        user_id: ws.userId,
        match
    });
    
    // Check if both staged
    if (match.player1_staged && match.player2_staged && !match.countdown_started) {
        match.countdown_started = true;
        match.status = 'countdown';
        
        // Start countdown after random delay (1-3 seconds)
        const delay = 1000 + Math.random() * 2000;
        
        setTimeout(() => {
            startCountdown(ws.matchId);
        }, delay);
    }
}

// Start the countdown sequence
function startCountdown(matchId) {
    const match = matches.get(matchId);
    if (!match) return;
    
    // Notify clients to start their local countdown
    broadcastToMatch(matchId, {
        type: 'tree_start',
        match
    });
    
    // Calculate when green light will come based on tree mode
    // Sportsman: 500ms x 3 = 1500ms
    // Pro: 400ms
    const greenLightDelay = match.tree_mode === 'pro' ? 400 : 1500;
    
    setTimeout(() => {
        match.status = 'racing';
        match.green_light_time = Date.now();
        
        broadcastToMatch(matchId, {
            type: 'green_light',
            match,
            green_time: match.green_light_time
        });
    }, greenLightDelay);
}

// Handle player launch
function handleLaunch(ws, data) {
    const match = matches.get(ws.matchId);
    if (!match) return;
    
    const playerNum = getPlayerNumber(match, ws.userId);
    if (playerNum === 0) return;
    
    const { reaction_time, is_foul } = data;
    
    if (playerNum === 1) {
        match.player1_launched = true;
        match.player1_reaction_time = reaction_time;
        match.player1_foul = is_foul;
    } else {
        match.player2_launched = true;
        match.player2_reaction_time = reaction_time;
        match.player2_foul = is_foul;
    }
    
    // Broadcast update
    broadcastToMatch(ws.matchId, {
        type: 'player_launched',
        user_id: ws.userId,
        reaction_time,
        is_foul,
        match
    });
    
    // Check if match is complete
    if (match.player1_launched && match.player2_launched) {
        finishMatch(ws.matchId);
    }
}

// Finish match and determine winner
function finishMatch(matchId) {
    const match = matches.get(matchId);
    if (!match) return;
    
    match.status = 'finished';
    
    // Determine winner
    let winnerId = 0;
    
    if (match.player1_foul && !match.player2_foul) {
        winnerId = match.player2_user_id;
    } else if (!match.player1_foul && match.player2_foul) {
        winnerId = match.player1_user_id;
    } else if (match.player1_foul && match.player2_foul) {
        // Both fouled - less negative wins (closer to 0)
        winnerId = match.player1_reaction_time > match.player2_reaction_time 
            ? match.player1_user_id 
            : match.player2_user_id;
    } else {
        // Neither fouled - lower positive time wins
        winnerId = match.player1_reaction_time < match.player2_reaction_time 
            ? match.player1_user_id 
            : match.player2_user_id;
    }
    
    match.winner_user_id = winnerId;
    
    // Broadcast result
    broadcastToMatch(matchId, {
        type: 'match_result',
        match,
        winner_user_id: winnerId
    });
    
    // Clean up match after a delay
    setTimeout(() => {
        matches.delete(matchId);
        console.log(`Match ${matchId} cleaned up`);
    }, 60000); // 1 minute
    
    console.log(`Match ${matchId} finished. Winner: ${winnerId}`);
}

// Handle player leaving
function handleLeave(ws, data) {
    handleDisconnect(ws);
}

// Handle disconnect
function handleDisconnect(ws) {
    if (ws.userId) {
        userConnections.delete(ws.userId);
        
        if (ws.matchId) {
            const match = matches.get(ws.matchId);
            if (match && match.status !== 'finished') {
                // Cancel match if still in progress
                match.status = 'cancelled';
                
                broadcastToMatch(ws.matchId, {
                    type: 'match_cancelled',
                    reason: 'opponent_disconnected'
                }, ws.userId);
                
                matches.delete(ws.matchId);
            }
        }
        
        console.log(`User ${ws.userId} disconnected`);
    }
}

// Utility functions
function getPlayerNumber(match, userId) {
    if (match.player1_user_id === userId) return 1;
    if (match.player2_user_id === userId) return 2;
    return 0;
}

function broadcastToMatch(matchId, data, excludeUserId = null) {
    const match = matches.get(matchId);
    if (!match) return;
    
    const message = JSON.stringify(data);
    
    [match.player1_user_id, match.player2_user_id].forEach(userId => {
        if (userId && userId !== excludeUserId) {
            const ws = userConnections.get(userId);
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(message);
            }
        }
    });
}

// Heartbeat to detect dead connections
const heartbeatInterval = setInterval(() => {
    wss.clients.forEach(ws => {
        if (ws.isAlive === false) {
            return ws.terminate();
        }
        ws.isAlive = false;
        ws.ping();
    });
}, 30000);

wss.on('close', () => {
    clearInterval(heartbeatInterval);
});

// Start server
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Deep Stage WebSocket Server listening on port ${PORT}`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
    console.log('Shutting down...');
    
    wss.clients.forEach(ws => {
        ws.close();
    });
    
    server.close(() => {
        console.log('Server closed');
        process.exit(0);
    });
});
