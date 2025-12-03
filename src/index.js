const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 4000;

// Middleware
app.use(cors());
app.use(express.json());

// Serve uploaded files
const uploadsDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use('/uploads', express.static(uploadsDir));

// Multer config for audio uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'audio-' + uniqueSuffix + path.extname(file.originalname));
  }
});
const upload = multer({ storage });

// In-memory state
let state = {
  requests: [],
  drones: {
    comms: [
      { id: 'comm-1', type: 'comms', status: 'idle', position: { lat: 28.6139, lng: 77.2090 }, target: null },
      { id: 'comm-2', type: 'comms', status: 'idle', position: { lat: 28.6139, lng: 77.2090 }, target: null },
      { id: 'comm-3', type: 'comms', status: 'idle', position: { lat: 28.6139, lng: 77.2090 }, target: null },
      { id: 'comm-4', type: 'comms', status: 'idle', position: { lat: 28.6139, lng: 77.2090 }, target: null }
    ],
    supply: []
  },
  base: { lat: 28.6139, lng: 77.2090, name: 'Base HQ' },
  nextRequestId: 1,
  nextDroneId: 1
};

// Helper functions
function generateId(prefix) {
  return `${prefix}-${state.nextDroneId++}`;
}

// Haversine distance calculation (km)
function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371; // Earth's radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng/2) * Math.sin(dLng/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

function createSupplyDrone(targetLat, targetLng, cargoType = 'sos') {
  return {
    id: generateId('supply'),
    type: 'supply',
    status: 'en_route',
    position: { ...state.base },
    target: { lat: targetLat, lng: targetLng },
    cargoType: cargoType
  };
}

// Movement helpers
function distance(a, b) {
  const dLat = a.lat - b.lat;
  const dLng = a.lng - b.lng;
  return Math.sqrt(dLat * dLat + dLng * dLng);
}

function stepTowards(current, target, stepSizeDeg) {
  const dLat = target.lat - current.lat;
  const dLng = target.lng - current.lng;
  const dist = Math.sqrt(dLat * dLat + dLng * dLng) || 1e-9;
  const ratio = Math.min(1, stepSizeDeg / dist);
  return {
    lat: current.lat + dLat * ratio,
    lng: current.lng + dLng * ratio,
  };
}

// Routes
app.get('/api/requests', (req, res) => {
  res.json(state.requests);
});

app.post('/api/requests', (req, res) => {
  const { citizenId, type, lat, lng } = req.body;
  
  // Validate distance from base (must be >= 100km)
  const distanceFromBase = haversineDistance(state.base.lat, state.base.lng, lat, lng);
  if (distanceFromBase < 100) {
    return res.status(400).json({ 
      error: `SOS location must be at least 100km from base. Current distance: ${distanceFromBase.toFixed(1)}km` 
    });
  }
  
  const request = {
    id: `req-${state.nextRequestId++}`,
    citizenId: citizenId || `citizen-${Math.floor(Math.random() * 1000)}`,
    type,
    lat,
    lng,
    status: 'pending',
    assignedDroneId: null,
    message: null,
    audioUrl: null,
    timestamp: new Date().toISOString()
  };
  
  state.requests.push(request);
  res.json(request);
});

app.post('/api/dispatch/:requestId', (req, res) => {
  const { requestId } = req.params;
  const { type } = req.body; // Optional type override from admin
  const request = state.requests.find(r => r.id === requestId);
  
  if (!request) {
    return res.status(404).json({ error: 'Request not found' });
  }
  
  if (request.status !== 'pending') {
    return res.status(400).json({ error: 'Request already dispatched' });
  }
  
  // Use admin-selected type or fall back to request type
  const cargoType = type || request.type;
  
  // Create supply drone with cargo type
  const drone = createSupplyDrone(request.lat, request.lng, cargoType);
  state.drones.supply.push(drone);
  
  // Update request
  request.status = 'en_route';
  request.assignedDroneId = drone.id;
  
  res.json({ request, drone });
});

app.get('/api/drones', (req, res) => {
  res.json({
    comms: state.drones.comms,
    supply: state.drones.supply,
    base: state.base
  });
});

app.post('/api/deploy-comms', (req, res) => {
  // Find SOS requests to target
  const sosRequests = state.requests.filter(r => r.status !== 'delivered');
  
  if (sosRequests.length === 0) {
    return res.status(400).json({ error: 'No SOS requests to deploy to' });
  }
  
  // Calculate centroid of SOS requests
  const centroid = {
    lat: sosRequests.reduce((sum, r) => sum + r.lat, 0) / sosRequests.length,
    lng: sosRequests.reduce((sum, r) => sum + r.lng, 0) / sosRequests.length
  };
  
  // Deploy comm drones around the centroid - tight formation near SOS
  const offsets = [
    { lat: 0.002, lng: 0 },     // North
    { lat: -0.002, lng: 0 },    // South  
    { lat: 0, lng: 0.002 },     // East
    { lat: 0, lng: -0.002 }     // West
  ];
  
  state.drones.comms.forEach((drone, idx) => {
    drone.status = 'in_transit';
    drone.position = { ...state.base };
    drone.target = {
      lat: centroid.lat + offsets[idx].lat,
      lng: centroid.lng + offsets[idx].lng
    };
  });
  
  res.json({ message: 'Communication drones deployed', centroid, drones: state.drones.comms });
});

app.patch('/api/requests/:id', (req, res) => {
  const { id } = req.params;
  const { type, message, audioUrl } = req.body;
  
  const request = state.requests.find(r => r.id === id);
  if (!request) {
    return res.status(404).json({ error: 'Request not found' });
  }
  
  // Update type if provided
  if (type !== undefined) {
    if (!['medical', 'rescue', 'food', 'crowd'].includes(type)) {
      return res.status(400).json({ error: 'Invalid type' });
    }
    request.type = type;
  }
  
  // Update message if provided
  if (message !== undefined) {
    request.message = message;
  }
  
  // Update audioUrl if provided
  if (audioUrl !== undefined) {
    request.audioUrl = audioUrl;
  }
  
  res.json(request);
});

// Audio upload endpoint
app.post('/api/upload/audio', upload.single('audio'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No audio file provided' });
  }
  
  const audioUrl = `/uploads/${req.file.filename}`;
  res.json({ url: audioUrl });
});

app.post('/api/reset', (req, res) => {
  // Reset state
  state.requests = [];
  state.drones.supply = [];
  state.nextRequestId = 1;
  state.nextDroneId = 1;
  
  // Reset comm drones to idle at base
  state.drones.comms.forEach(drone => {
    drone.status = 'idle';
    drone.position = { ...state.base };
    drone.target = null;
  });
  
  res.json({ message: 'State reset' });
});

// Simulation loop: move drones and complete deliveries
const TICK_MS = 50; // ultra fast updates for demo
const SUPPLY_SPEED_DEG = 0.015; // 3x faster movement for demo
const COMMS_SPEED_DEG = 0.012;
const ARRIVAL_THRESHOLD = 0.001; // degrees

setInterval(() => {
  // Move supply drones towards targets
  for (const drone of state.drones.supply) {
    if (drone.status === 'en_route' && drone.target) {
      const nextPos = stepTowards(drone.position, drone.target, SUPPLY_SPEED_DEG);
      drone.position = nextPos;
      if (distance(drone.position, drone.target) <= ARRIVAL_THRESHOLD) {
        // Arrived
        drone.position = { ...drone.target };
        drone.status = 'delivered';
        // Mark linked request delivered
        const req = state.requests.find(r => r.assignedDroneId === drone.id);
        if (req) {
          req.status = 'delivered';
        }
        // Clear target
        drone.target = null;
      }
    }
  }

  // Move comm drones to their coverage targets
  for (const drone of state.drones.comms) {
    if (drone.status === 'in_transit' && drone.target) {
      const nextPos = stepTowards(drone.position, drone.target, COMMS_SPEED_DEG);
      drone.position = nextPos;
      if (distance(drone.position, drone.target) <= ARRIVAL_THRESHOLD) {
        drone.position = { ...drone.target };
        drone.status = 'active';
        drone.target = null;
      }
    }
  }
}, TICK_MS);

// Start server
app.listen(PORT, () => {
  console.log(`Backend running on http://localhost:${PORT}`);
});
