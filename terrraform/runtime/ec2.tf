############################################
# Security Group
############################################

resource "aws_security_group" "app_sg" {
  name        = "app-sg-${var.deployment_id}"
  description = "Allow SSH and HTTP"

  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

############################################
# EC2 Instance
############################################

resource "aws_instance" "app" {
  ami           = "ami-0f5ee92e2d63afc18"
  instance_type = "t2.micro"

  key_name = "terraform-key"

  vpc_security_group_ids = [aws_security_group.app_sg.id]

  iam_instance_profile = "ec2-devops-instance-profile"

  user_data = <<EOF
#!/bin/bash

apt-get update -y
apt-get install -y docker.io curl unzip

systemctl start docker
systemctl enable docker

# Install AWS CLI v2
curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip"
unzip awscliv2.zip
./aws/install

cat << 'SCRIPT' > /home/ubuntu/deploy.sh
#!/bin/bash

REGION="ap-south-1"
PARAM="/devops/latest-image"

IMAGE=$(aws ssm get-parameter \
  --name $PARAM \
  --region $REGION \
  --query "Parameter.Value" \
  --output text)

aws ecr get-login-password --region $REGION | docker login \
--username AWS \
--password-stdin $(echo $IMAGE | cut -d'/' -f1)

docker pull $IMAGE
docker stop app || true
docker rm app || true
docker run -d -p 80:80 --name app $IMAGE
SCRIPT

chmod +x /home/ubuntu/deploy.sh

(crontab -l 2>/dev/null; echo "* * * * * /home/ubuntu/deploy.sh") | crontab -

EOF

  tags = {
    Name         = "app-${var.deployment_id}"
    DeploymentId = var.deployment_id
  }
}